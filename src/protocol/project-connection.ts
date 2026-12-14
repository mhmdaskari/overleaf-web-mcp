import { McpError } from '../core/errors.js'
import { FifoQueue } from '../core/queue.js'
import type { OtProtocol } from '../core/revision.js'
import { normalizeLf } from '../core/text.js'
import { flattenProjectTree, type ProjectEntity, type RawEntity, type RawFolder } from '../overleaf/tree.js'
import { historyVisibleContent, type HistorySnapshot } from './ot.js'
import { notConnectedError } from './socketio09-client.js'
import { assertUpdatePermitted } from './update-access.js'
import { upstreamReason } from './upstream-reason.js'

export interface SocketPeerLike {
  on(event: string, listener: (...args: any[]) => void): this
  once(event: string, listener: (...args: any[]) => void): this
  removeListener(event: string, listener: (...args: any[]) => void): this
  call(name: string, args: unknown[], timeoutMs: number): Promise<unknown[]>
  close(): void
  readonly closed?: boolean
}

export interface JoinProjectData {
  publicId: string
  project: {
    _id: string
    rootFolder: RawFolder[]
    trackChangesState?: boolean | Record<string, boolean | undefined>
    rootDoc_id?: string
    compiler?: string
    imageName?: string
    spellCheckLanguage?: string
    /** The project owner's features; read defensively, since any key can be missing. */
    features?: {
      trackChanges?: boolean
      trackChangesVisible?: boolean
      [key: string]: unknown
    }
    [key: string]: unknown
  }
  permissionsLevel: string
  protocolVersion: number
}

export interface JoinedDocument {
  docId: string
  protocol: OtProtocol
  version: number
  content: string
  ranges: unknown
  rawSnapshot: string | HistorySnapshot
}

export interface ProjectConnectionOptions {
  projectId: string
  peer: SocketPeerLike
  join: JoinProjectData
  supportedProtocolVersions: number[]
  currentUserId?: string
  callTimeoutMs?: number
  applyTimeoutMs?: number
}

// Fatal, so only bytes that are not UTF-8 fail; a real U+FFFD in the text decodes like any character.
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/** Overleaf sends each ShareJS line as the latin1 string of its UTF-8 bytes. */
function decodeLegacyLine(line: string): string {
  // A code unit above 0xFF means the line was never byte-encoded and is already text.
  if (/[\u0100-\u{10FFFF}]/u.test(line)) return line
  try {
    return utf8.decode(Buffer.from(line, 'latin1'))
  } catch {
    return line
  }
}

/** Decodes one range entry's `op.i`, `op.d`, and `op.c` into a copy; positions, ids, and metadata are not encoded. */
function decodeRangeEntry(entry: unknown): unknown {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry
  const { op } = entry as { op?: unknown }
  if (!op || typeof op !== 'object' || Array.isArray(op)) return entry
  const decoded: Record<string, unknown> = { ...(op as Record<string, unknown>) }
  for (const key of ['i', 'd', 'c']) {
    const value = decoded[key]
    if (typeof value === 'string') decoded[key] = decodeLegacyLine(value)
  }
  return { ...(entry as Record<string, unknown>), op: decoded }
}

/**
 * With `encodeRanges`, Overleaf sends a ShareJS document's range text as the latin1 string of its
 * UTF-8 bytes, like the lines. The frame is left as received and a decoded copy is returned.
 */
function decodeLegacyRanges(ranges: unknown): unknown {
  if (!ranges || typeof ranges !== 'object' || Array.isArray(ranges)) return ranges
  const copy: Record<string, unknown> = { ...(ranges as Record<string, unknown>) }
  for (const key of ['changes', 'comments']) {
    const entries = copy[key]
    if (Array.isArray(entries)) copy[key] = entries.map(decodeRangeEntry)
  }
  return copy
}

function effectiveTrackChanges(
  state: boolean | Record<string, boolean | undefined> | undefined,
  userId?: string
): boolean {
  if (state === true) return true
  if (!state || typeof state === 'boolean') return false
  if (userId) return state[userId] === true
  return state.__guests__ === true
}

function findFolder(folders: RawFolder[], folderId: string): RawFolder | undefined {
  for (const folder of folders) {
    if (folder._id === folderId) return folder
    const nested = findFolder(folder.folders ?? [], folderId)
    if (nested) return nested
  }
  return undefined
}

function renameEntity(folders: RawFolder[], entityId: string, name: string): boolean {
  for (const folder of folders) {
    const entity = [folder, ...(folder.docs ?? []), ...(folder.fileRefs ?? [])].find(
      candidate => candidate._id === entityId
    )
    if (entity) {
      entity.name = name
      return true
    }
    if (renameEntity(folder.folders ?? [], entityId, name)) return true
  }
  return false
}

type RemovedEntity =
  { type: 'doc'; value: RawEntity } | { type: 'file'; value: RawEntity } | { type: 'folder'; value: RawFolder }

function takeEntity(folders: RawFolder[], entityId: string): RemovedEntity | undefined {
  for (const folder of folders) {
    const docIndex = (folder.docs ?? []).findIndex(entity => entity._id === entityId)
    if (docIndex >= 0) {
      const value = folder.docs?.splice(docIndex, 1)[0]
      if (value) return { type: 'doc', value }
    }
    const fileIndex = (folder.fileRefs ?? []).findIndex(entity => entity._id === entityId)
    if (fileIndex >= 0) {
      const value = folder.fileRefs?.splice(fileIndex, 1)[0]
      if (value) return { type: 'file', value }
    }
    const folderIndex = (folder.folders ?? []).findIndex(entity => entity._id === entityId)
    if (folderIndex >= 0) {
      const value = folder.folders?.splice(folderIndex, 1)[0]
      if (value) return { type: 'folder', value }
    }
    const nested = takeEntity(folder.folders ?? [], entityId)
    if (nested) return nested
  }
  return undefined
}

function insertEntity(folder: RawFolder, entity: RemovedEntity): void {
  if (entity.type === 'doc') (folder.docs ??= []).push(entity.value)
  else if (entity.type === 'file') (folder.fileRefs ??= []).push(entity.value)
  else (folder.folders ??= []).push(entity.value)
}

/**
 * Owns one joined project socket and its collaboration state.
 * A project-wide FIFO protects Overleaf's client-wide join/leave epoch across all documents.
 */
export class ProjectConnection {
  readonly projectId: string
  readonly peer: SocketPeerLike
  readonly project: JoinProjectData['project']
  readonly permissionsLevel: string
  readonly protocolVersion: number
  readonly publicId: string
  readonly trackChangesActive: boolean
  readonly queue = new FifoQueue()
  readonly #callTimeoutMs: number
  readonly #applyTimeoutMs: number
  #disconnected = false

  constructor(options: ProjectConnectionOptions) {
    if (!options.supportedProtocolVersions.includes(options.join.protocolVersion)) {
      options.peer.close()
      throw new McpError(
        'PROTOCOL_UNSUPPORTED',
        `Overleaf protocol version ${options.join.protocolVersion} is unsupported.`,
        {
          details: {
            actual: options.join.protocolVersion,
            supported: options.supportedProtocolVersions,
          },
        }
      )
    }
    if (options.join.project._id !== options.projectId) {
      options.peer.close()
      throw new McpError('PROTOCOL_UNSUPPORTED', 'joinProject returned a different project.')
    }
    this.projectId = options.projectId
    this.peer = options.peer
    this.project = structuredClone(options.join.project)
    this.permissionsLevel = options.join.permissionsLevel
    this.protocolVersion = options.join.protocolVersion
    this.publicId = options.join.publicId
    this.trackChangesActive = effectiveTrackChanges(options.join.project.trackChangesState, options.currentUserId)
    this.#callTimeoutMs = options.callTimeoutMs ?? 30_000
    this.#applyTimeoutMs = options.applyTimeoutMs ?? this.#callTimeoutMs

    this.peer.once('disconnect', () => {
      this.#disconnected = true
    })
    // The `recive*` spelling is part of Overleaf's wire protocol and must not be corrected locally.
    this.peer.on('reciveEntityRename', (entityId: unknown, name: unknown) => {
      if (typeof entityId === 'string' && typeof name === 'string') {
        renameEntity(this.project.rootFolder, entityId, name)
      }
    })
    this.peer.on('removeEntity', (entityId: unknown) => {
      if (typeof entityId === 'string') takeEntity(this.project.rootFolder, entityId)
    })
    this.peer.on('reciveEntityMove', (entityId: unknown, folderId: unknown) => {
      if (typeof entityId !== 'string' || typeof folderId !== 'string') return
      const destination = findFolder(this.project.rootFolder, folderId)
      if (!destination) return
      const entity = takeEntity(this.project.rootFolder, entityId)
      if (!entity) return
      insertEntity(destination, entity)
    })
    this.peer.on('reciveNewFolder', (folderId: unknown, folder: unknown) => {
      if (typeof folderId !== 'string' || !folder || typeof folder !== 'object') return
      const destination = findFolder(this.project.rootFolder, folderId)
      const value = folder as RawFolder
      if (destination && typeof value._id === 'string' && typeof value.name === 'string') {
        ;(destination.folders ??= []).push(value)
      }
    })
    this.peer.on('reciveNewDoc', (folderId: unknown, doc: unknown) => {
      if (typeof folderId !== 'string' || !doc || typeof doc !== 'object') return
      const destination = findFolder(this.project.rootFolder, folderId)
      const value = doc as RawEntity
      if (destination && typeof value._id === 'string' && typeof value.name === 'string') {
        ;(destination.docs ??= []).push(value)
      }
    })
    this.peer.on('reciveNewFile', (folderId: unknown, file: unknown) => {
      if (typeof folderId !== 'string' || !file || typeof file !== 'object') return
      const destination = findFolder(this.project.rootFolder, folderId)
      const value = file as RawEntity
      if (destination && typeof value._id === 'string' && typeof value.name === 'string') {
        ;(destination.fileRefs ??= []).push(value)
      }
    })
  }

  /** True once the socket has gone; the cache then opens a fresh connection for the next call. */
  get closed(): boolean {
    return this.#disconnected || this.peer.closed === true
  }

  get rootFolderId(): string {
    const id = this.project.rootFolder[0]?._id
    if (!id) throw new McpError('PROTOCOL_UNSUPPORTED', 'Project has no root folder.')
    return id
  }

  /**
   * The root document Overleaf compiles by default, as declared in the joinProject payload.
   *
   * Callers that compile without naming a root would otherwise silently build whatever stub
   * a blank project shipped with, even when the real manuscript lives elsewhere.
   */
  get rootDocId(): string | undefined {
    const id = this.project.rootDoc_id
    return typeof id === 'string' && id !== '' ? id : undefined
  }

  get compiler(): string | undefined {
    const compiler = this.project.compiler
    return typeof compiler === 'string' && compiler !== '' ? compiler : undefined
  }

  get imageName(): string | undefined {
    const imageName = this.project.imageName
    return typeof imageName === 'string' && imageName !== '' ? imageName : undefined
  }

  /** Spell-check language code, absent when Overleaf reports none or spell checking is off. */
  get spellCheckLanguage(): string | undefined {
    const language = this.project.spellCheckLanguage
    return typeof language === 'string' && language !== '' ? language : undefined
  }

  getTree(): ProjectEntity[] {
    return flattenProjectTree(this.project.rootFolder)
  }

  async withDocument<T>(docId: string, operation: (document: JoinedDocument) => Promise<T>): Promise<T> {
    // Documents are joined only for one queued operation, avoiding stale client-side snapshots.
    return await this.queue.run(async () => {
      const document = await this.joinDocument(docId)
      let result: T
      try {
        result = await operation(document)
      } catch (error) {
        try {
          await this.leaveDocument(docId)
        } catch {
          // Preserve the primary error; the socket will be recycled if needed.
        }
        throw error
      }
      try {
        await this.leaveDocument(docId)
      } catch (error) {
        throw new McpError('PARTIAL_CLEANUP', 'Document operation succeeded but leaveDoc failed.', {
          cause: error,
        })
      }
      return result
    })
  }

  async joinDocument(docId: string): Promise<JoinedDocument> {
    const args = await this.#read('joinDoc', [docId, { encodeRanges: true, supportsHistoryOT: true }])
    const [error, rawLines, rawVersion, , ranges, rawType = 'sharejs-text-ot'] = args
    if (error) {
      throw new McpError('REMOTE_ERROR', 'Overleaf refused to open the document.', {
        details: { event: 'joinDoc', reason: upstreamReason(error) },
      })
    }
    if (!Number.isInteger(rawVersion)) {
      throw new McpError('PROTOCOL_UNSUPPORTED', 'joinDoc returned an invalid version.')
    }

    if (rawType === 'history-ot') {
      if (!rawLines || typeof rawLines !== 'object' || typeof (rawLines as HistorySnapshot).content !== 'string') {
        throw new McpError('PROTOCOL_UNSUPPORTED', 'Invalid history-OT snapshot.')
      }
      const snapshot = rawLines as HistorySnapshot
      return {
        docId,
        protocol: 'history-ot',
        version: rawVersion as number,
        content: normalizeLf(historyVisibleContent(snapshot)),
        ranges,
        rawSnapshot: snapshot,
      }
    }

    if (rawType !== 'sharejs-text-ot' && rawType !== 'sharejs') {
      // Named only when it is a short identifier; anything else came from Overleaf as free text.
      const name = typeof rawType === 'string' && /^[a-z][a-z0-9-]{0,63}$/u.test(rawType) ? rawType : 'unrecognized'
      throw new McpError('PROTOCOL_UNSUPPORTED', `Unsupported document protocol ${name}.`)
    }
    if (!Array.isArray(rawLines) || rawLines.some(line => typeof line !== 'string')) {
      throw new McpError('PROTOCOL_UNSUPPORTED', 'Invalid ShareJS snapshot.')
    }
    const content = normalizeLf((rawLines as string[]).map(decodeLegacyLine).join('\n'))
    return {
      docId,
      protocol: 'sharejs',
      version: rawVersion as number,
      content,
      ranges: decodeLegacyRanges(ranges),
      rawSnapshot: content,
    }
  }

  async leaveDocument(docId: string): Promise<void> {
    const [error] = await this.#read('leaveDoc', [docId])
    if (error) {
      throw new McpError('REMOTE_ERROR', 'Overleaf refused to close the document.', {
        details: { event: 'leaveDoc', reason: upstreamReason(error) },
      })
    }
  }

  async submitUpdate(docId: string, update: Record<string, unknown>): Promise<void> {
    const version = update.v
    if (!Number.isInteger(version)) {
      throw new McpError('INVALID_ARGUMENT', 'OT update requires an integer version.')
    }
    // Overleaf answers an update beyond this account's access with `not authorized` and drops the socket.
    assertUpdatePermitted(this.permissionsLevel, update)
    if (this.closed) throw notConnectedError()

    let appliedTimer: NodeJS.Timeout | undefined
    let onApplied: ((message: unknown) => void) | undefined
    let onUpdateError: ((error: unknown, message?: unknown) => void) | undefined
    let onDisconnect: (() => void) | undefined
    // Overleaf's own refusal, which says more than the disconnect that follows it.
    let refused: McpError | undefined
    const cleanup = (): void => {
      if (appliedTimer) clearTimeout(appliedTimer)
      if (onApplied) this.peer.removeListener('otUpdateApplied', onApplied)
      if (onUpdateError) this.peer.removeListener('otUpdateError', onUpdateError)
      if (onDisconnect) this.peer.removeListener('disconnect', onDisconnect)
    }
    const applied = new Promise<void>((resolve, reject) => {
      onApplied = message => {
        if (
          message &&
          typeof message === 'object' &&
          (message as { doc?: unknown }).doc === docId &&
          (message as { v?: unknown }).v === version
        ) {
          cleanup()
          resolve()
        }
      }
      onUpdateError = (error, message) => {
        const metadata = message as { doc_id?: unknown } | undefined
        if (metadata?.doc_id !== undefined && metadata.doc_id !== docId) return
        cleanup()
        // Overleaf disconnects a socket after every otUpdateError, so this one is never reused.
        this.#disconnected = true
        // Only the error string can carry document text or ids, so it is reduced to a known reason.
        if (error === 'update is too large') {
          // real-time sends this to the sender alone, before the update reaches the document.
          refused = new McpError(
            'UPDATE_TOO_LARGE',
            'Overleaf refused the update as too large and stored nothing. Split the change into smaller write_file or write_section calls, using a fresh revision for each call.',
            { retryable: false, details: { outcome: 'not_applied', reason: 'update_too_large' } }
          )
          reject(refused)
          return
        }
        // Any other error reaches every client joined to the document and may follow the update
        // being applied, or come from another client's update, so the outcome is unknown.
        refused = new McpError(
          'OUTCOME_UNKNOWN',
          'Overleaf reported an error on the document after the OT update was sent.',
          { details: { event: 'otUpdateError', reason: upstreamReason(error) } }
        )
        reject(refused)
      }
      // A socket lost after the acknowledgement can no longer deliver otUpdateApplied.
      onDisconnect = () => {
        cleanup()
        reject(new McpError('OUTCOME_UNKNOWN', 'The Overleaf socket closed before the OT update was confirmed.'))
      }
      this.peer.on('otUpdateApplied', onApplied)
      this.peer.on('otUpdateError', onUpdateError)
      this.peer.on('disconnect', onDisconnect)
      appliedTimer = setTimeout(() => {
        cleanup()
        reject(new McpError('TIMEOUT', 'Timed out waiting for otUpdateApplied.'))
      }, this.#applyTimeoutMs)
    })
    // It can settle while the acknowledgement is still awaited; it is awaited, or dropped, below.
    void applied.catch(() => undefined)

    try {
      // The callback acknowledges receipt; only the matching event confirms application.
      let reply: unknown[]
      try {
        reply = await this.peer.call('applyOtUpdate', [docId, update], this.#applyTimeoutMs)
      } catch (error) {
        if (refused !== undefined) throw refused
        // The socket was open, so the update was sent: any failure but a timeout leaves it unknown.
        throw error instanceof McpError && ['TIMEOUT', 'OUTCOME_UNKNOWN'].includes(error.code)
          ? error
          : new McpError('OUTCOME_UNKNOWN', 'The Overleaf socket failed after the OT update was sent.', {
              cause: error,
            })
      }
      const [error] = reply
      if (error) {
        throw new McpError('REMOTE_ERROR', 'Overleaf refused the OT update.', {
          details: { event: 'applyOtUpdate', reason: upstreamReason(error) },
        })
      }
      await applied
    } catch (error) {
      cleanup()
      throw error
    }
  }

  close(): void {
    this.peer.close()
  }

  /** A read changes nothing, so a socket lost before its reply is an ordinary, retryable failure. */
  async #read(name: string, args: unknown[]): Promise<unknown[]> {
    try {
      return await this.peer.call(name, args, this.#callTimeoutMs)
    } catch (error) {
      if (error instanceof McpError && error.code === 'TIMEOUT') {
        // A socket that stopped answering is not reused: the cache replaces it on the next call.
        this.#disconnected = true
        throw new McpError('TIMEOUT', error.message, { retryable: true, details: { event: name }, cause: error })
      }
      if (!(error instanceof McpError) || error.code !== 'OUTCOME_UNKNOWN') throw error
      throw new McpError('REMOTE_ERROR', 'The Overleaf socket closed before it answered.', {
        retryable: true,
        details: { event: name, reason: 'disconnected' },
        cause: error,
      })
    }
  }
}
