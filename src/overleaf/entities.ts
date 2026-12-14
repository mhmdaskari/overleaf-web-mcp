import { constants } from 'node:fs'
import { access, lstat, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, posix } from 'node:path'

import { McpError } from '../core/errors.js'
import { gitBlobHash } from '../core/hash.js'
import { localFileFailure, replaceFileAtomically } from '../core/local-download.js'
import { AccessPolicy } from '../core/policy.js'
import type { FifoQueue } from '../core/queue.js'
import { ERROR_CODE_PATTERN } from '../http/client.js'
import {
  normalizeProjectPath,
  parentPath,
  resolveProjectPath,
  TREE_HASH_NOTE,
  type ProjectEntity,
  type ProjectTree,
} from './tree.js'
import type { ProjectTag } from './tags.js'

interface EntityHttp {
  postJson(path: string, body?: unknown): Promise<unknown>
  deleteJson(path: string): Promise<unknown>
  postForm(path: string, form: FormData): Promise<unknown>
  getBytes(path: string): Promise<Uint8Array>
}

interface TreeConnection {
  queue: FifoQueue
  getTree(): ProjectEntity[]
  rootFolderId: string
  trackChangesActive: boolean
  rootDocId?: string | undefined
  compiler?: string | undefined
  imageName?: string | undefined
  spellCheckLanguage?: string | undefined
}

/** Overleaf reports every upload rejection as HTTP 422 with a machine-readable code. */
const UPLOAD_ERRORS: Record<string, string> = {
  duplicate_file_name:
    'Overleaf already holds an entity with this name in the destination folder that an upload cannot replace, usually a folder. Delete or rename it first.',
  invalid_filename:
    'Overleaf rejected the file name. Names are limited to 150 characters and may not use reserved names or path separators.',
  project_has_too_many_files: 'The project has reached its file-count limit.',
  folder_not_found: 'The destination folder no longer exists in the project tree.',
}

interface UploadResponse {
  success?: boolean
  error?: unknown
  entity_id?: string
  entity_type?: string
  hash?: string
}

function parseUploadResponse(value: unknown): UploadResponse {
  const body: unknown = Array.isArray(value) ? value[0] : value
  return body !== null && typeof body === 'object' ? body : {}
}

function uploadFailure(error: unknown): McpError {
  // Only a short machine-readable code is passed on, never free text from the response body.
  const code = typeof error === 'string' && ERROR_CODE_PATTERN.test(error) ? error : undefined
  const detail = code === undefined ? undefined : UPLOAD_ERRORS[code]
  return new McpError(
    'INVALID_ARGUMENT',
    detail ?? 'Overleaf rejected the upload.',
    code === undefined ? {} : { details: { overleafError: code } }
  )
}

/**
 * What manage_entity reports: the entity acted on, or for a new folder the folder Overleaf
 * described, left out when it described none. Tree operations are never tracked changes.
 */
export type ManagedEntity =
  | {
      action: 'create_folder'
      created?: { _id: string; name: string }
      trackChangesActive: boolean
      writeMode: 'untracked'
    }
  | { action: 'rename' | 'move' | 'delete'; id: string; trackChangesActive: boolean; writeMode: 'untracked' }

/** A created folder as Overleaf reports it, reduced to the two fields a caller needs. */
function createdFolder(value: unknown): { _id: string; name: string } | undefined {
  const created = value as { _id?: unknown; name?: unknown } | null
  return typeof created?._id === 'string' && typeof created.name === 'string'
    ? { _id: created._id, name: created.name }
    : undefined
}

interface EntityConnections {
  withConnection<T>(projectId: string, operation: (connection: TreeConnection) => Promise<T>): Promise<T>
  invalidate(projectId: string): Promise<void>
}

export interface UploadFileOptions {
  /**
   * `skip` leaves an entity already at the destination path untouched and sends nothing. It is
   * checked inside the upload's queue job, so nothing this process does can slip in between.
   */
  ifExists?: 'replace' | 'skip' | undefined
  /**
   * `false` refuses to replace anything (`CONFIRMATION_MISMATCH`); `true` confirms replacing a
   * binary file. Omitted, replacing a binary needs `expectedHash`.
   */
  overwrite?: boolean | undefined
  /**
   * The git blob hash `get_project_tree` reported for the binary file being replaced. It is
   * compared just before the upload, not atomically with it: the upload route takes no
   * expected state, so a replacement landing in between is lost.
   */
  expectedHash?: string | undefined
  /** Confirms replacing a text document, a blind write with no revision check. */
  uncheckedDocumentReplace?: boolean | undefined
  /**
   * Keeps the project socket afterwards instead of rejoining for the next call. Only for a bulk
   * caller that resolved every path from one fresh tree and reads a fresh one when it is done.
   */
  keepConnection?: boolean | undefined
}

/** Options for one step of a bulk operation; see `UploadFileOptions.keepConnection`. */
export interface EntityStepOptions {
  keepConnection?: boolean | undefined
}

/** What an upload replaced, and how Overleaf records it. */
export interface UploadedFile {
  entityId?: string
  entityType?: 'doc' | 'file'
  path: string
  replaced: boolean
  /** Git blob hash of the bytes sent, for binary files. */
  hash?: string
  trackChangesActive: boolean
  /**
   * `tracked` when a text document replaced a text document while track changes is on for this
   * account, since Overleaf then records the difference as tracked changes; otherwise `untracked`.
   */
  writeMode: 'untracked' | 'tracked'
}

/** With `ifExists: 'skip'`, what was already at the path and left alone. */
export interface SkippedUpload {
  path: string
  skipped: true
  entityId: string
  entityType: 'doc' | 'file'
}

function describeEntity(entity: ProjectEntity): string {
  return entity.type === 'doc' ? 'text document' : entity.type === 'file' ? 'binary file' : 'folder'
}

export type EntityAction =
  | { action: 'create_folder'; path: string }
  | { action: 'rename'; path: string; newName: string }
  | { action: 'move'; path: string; destinationFolderPath: string }
  | { action: 'delete'; path: string; confirmPath: string }

function endpointType(entity: ProjectEntity): string {
  return entity.type === 'file' ? 'file' : entity.type
}

function validateName(name: string): void {
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    throw new McpError('INVALID_ARGUMENT', `Invalid entity name: ${name}`)
  }
}

function localFileExists(localPath: string, cause?: unknown): McpError {
  return new McpError(
    'INVALID_ARGUMENT',
    `${localPath} already exists. Pass overwrite: true to replace it.`,
    cause === undefined ? {} : { cause }
  )
}

function resolveFolderId(connection: TreeConnection, path: string): string {
  if (path === '') return connection.rootFolderId
  return resolveProjectPath(connection.getTree(), path, 'folder').id
}

/** Overleaf refuses a second entity with the same name in one folder, comparing names exactly. */
function assertPathFree(connection: TreeConnection, path: string): void {
  const taken = connection.getTree().find(entity => entity.path === path)
  if (taken !== undefined) {
    throw new McpError(
      'INVALID_ARGUMENT',
      `The project already holds a ${describeEntity(taken)} at ${path}, and a folder cannot hold two entities with the same name. Nothing was changed.`
    )
  }
}

export class EntitiesApi {
  readonly #http: EntityHttp
  readonly #connections: EntityConnections
  readonly #policy: AccessPolicy
  readonly #listTags: (() => Promise<ProjectTag[]>) | undefined

  constructor(
    http: EntityHttp,
    connections: EntityConnections,
    policy: AccessPolicy = AccessPolicy.permissive,
    /** Reads the account's tags, for `includeTags`. */
    listTags?: () => Promise<ProjectTag[]>
  ) {
    this.#http = http
    this.#connections = connections
    this.#policy = policy
    this.#listTags = listTags
  }

  /** The tree; with `includeTags`, also the account's tags on the project, from one more read. */
  async getProjectTree(projectId: string, options: { includeTags?: boolean | undefined } = {}): Promise<ProjectTree> {
    this.#policy.assertProject(projectId)
    this.#policy.assertEffect('overleaf-read')
    const tree = await this.#readTree(projectId)
    if (options.includeTags !== true) return tree
    if (this.#listTags === undefined) {
      throw new McpError('PROTOCOL_UNSUPPORTED', 'This backend cannot read project tags.')
    }
    const tags = await this.#listTags()
    return {
      ...tree,
      tags: tags.filter(tag => tag.projectIds.includes(projectId)).map(tag => ({ id: tag.id, name: tag.name })),
    }
  }

  async #readTree(projectId: string): Promise<ProjectTree> {
    return await this.#connections.withConnection(
      projectId,
      async connection =>
        await connection.queue.run(() => {
          const entities = connection.getTree()
          const rootDocPath =
            connection.rootDocId === undefined
              ? undefined
              : entities.find(entity => entity.id === connection.rootDocId)?.path
          return {
            entities,
            ...(rootDocPath === undefined ? {} : { rootDocPath }),
            ...(connection.compiler === undefined ? {} : { compiler: connection.compiler }),
            ...(connection.imageName === undefined ? {} : { imageName: connection.imageName }),
            ...(connection.spellCheckLanguage === undefined
              ? {}
              : { spellCheckLanguage: connection.spellCheckLanguage }),
            trackChangesActive: connection.trackChangesActive,
            hashNote: TREE_HASH_NOTE,
          }
        })
    )
  }

  /** Resolves the project's configured root document, used when a compile names no root. */
  async getRootDocument(projectId: string): Promise<ProjectEntity | undefined> {
    this.#policy.assertProject(projectId)
    return await this.#connections.withConnection(
      projectId,
      async connection =>
        await connection.queue.run(() => {
          if (connection.rootDocId === undefined) return undefined
          return connection.getTree().find(entity => entity.id === connection.rootDocId)
        })
    )
  }

  async createEmptyFile(projectId: string, filePath: string): Promise<unknown> {
    this.#policy.assertProject(projectId)
    this.#policy.assertEffect('overleaf-write')
    const normalized = normalizeProjectPath(filePath)
    const name = posix.basename(normalized)
    validateName(name)
    const created = await this.#connections.withConnection(
      projectId,
      async connection =>
        await connection.queue.run(async () => {
          const parentFolderId = resolveFolderId(connection, parentPath(normalized))
          return await this.#http.postJson(`/project/${encodeURIComponent(projectId)}/doc`, {
            parent_folder_id: parentFolderId,
            name,
          })
        })
    )
    await this.#connections.invalidate(projectId)
    return created
  }

  async manageEntity(projectId: string, input: EntityAction, options: EntityStepOptions = {}): Promise<ManagedEntity> {
    this.#policy.assertProject(projectId)
    this.#policy.assertEffect(input.action === 'delete' ? 'overleaf-delete' : 'overleaf-write')
    const normalized = normalizeProjectPath(input.path)
    const project = encodeURIComponent(projectId)
    const result = await this.#connections.withConnection(
      projectId,
      async connection =>
        await connection.queue.run(async (): Promise<ManagedEntity> => {
          if (input.action === 'create_folder') {
            const name = posix.basename(normalized)
            validateName(name)
            const parentFolderId = resolveFolderId(connection, parentPath(normalized))
            // Joined again, since a trailing slash survives normalizing and no tree path ends in one.
            assertPathFree(connection, posix.join(parentPath(normalized), name))
            const created = await this.#http.postJson(`/project/${project}/folder`, {
              parent_folder_id: parentFolderId,
              name,
            })
            const folder = createdFolder(created)
            return {
              action: input.action,
              ...(folder === undefined ? {} : { created: folder }),
              trackChangesActive: connection.trackChangesActive,
              writeMode: 'untracked',
            }
          }

          const entity = resolveProjectPath(connection.getTree(), normalized)
          const route = `/project/${project}/${endpointType(entity)}/${encodeURIComponent(entity.id)}`
          if (input.action === 'rename') {
            validateName(input.newName)
            assertPathFree(connection, posix.join(parentPath(normalized), input.newName))
            await this.#http.postJson(`${route}/rename`, {
              name: input.newName,
            })
            return {
              action: input.action,
              id: entity.id,
              trackChangesActive: connection.trackChangesActive,
              writeMode: 'untracked',
            }
          }
          if (input.action === 'move') {
            const destination =
              input.destinationFolderPath === '' ? '' : normalizeProjectPath(input.destinationFolderPath)
            const folderId = resolveFolderId(connection, destination)
            if (entity.type === 'folder' && (destination === normalized || destination.startsWith(`${normalized}/`))) {
              throw new McpError(
                'INVALID_ARGUMENT',
                `${normalized} cannot be moved into itself or one of its own folders. Nothing was changed.`
              )
            }
            // Moving into the folder that already holds it collides with itself, as Overleaf also judges it.
            assertPathFree(connection, destination === '' ? entity.name : `${destination}/${entity.name}`)
            await this.#http.postJson(`${route}/move`, {
              folder_id: folderId,
            })
            return {
              action: input.action,
              id: entity.id,
              trackChangesActive: connection.trackChangesActive,
              writeMode: 'untracked',
            }
          }
          if (normalizeProjectPath(input.confirmPath) !== normalized || input.confirmPath !== input.path) {
            throw new McpError(
              'CONFIRMATION_MISMATCH',
              'confirmPath must exactly match path before an entity can be deleted.'
            )
          }
          await this.#http.deleteJson(route)
          return {
            action: input.action,
            id: entity.id,
            trackChangesActive: connection.trackChangesActive,
            writeMode: 'untracked',
          }
        })
    )
    if (options.keepConnection !== true) await this.#connections.invalidate(projectId)
    return result
  }

  /**
   * Uploads a local file, replacing an entity already at the destination path only when asked:
   * a binary with `overwrite: true` or a matching `expectedHash`, a document with
   * `uncheckedDocumentReplace: true`.
   *
   * Overleaf upserts by name inside the destination folder. Per its source, a text document
   * replaced by text keeps its `entity_id`; a replaced binary, or a change between document and
   * binary, gets a new one. Overleaf, not the caller, decides whether the result is a text `doc`
   * or a binary `file`, by extension and UTF-8 validity. Replacing a `doc` this way is a blind
   * write with no revision check, so a collaborator's concurrent edit is overwritten; Overleaf
   * records it as tracked changes when track changes is on for this user, which the
   * `writeMode: 'untracked'` in the result does not reflect yet. Use `write_file` when that
   * matters.
   */
  async uploadFile(
    projectId: string,
    localPath: string,
    destinationFolderPath?: string,
    destinationName?: string,
    options?: UploadFileOptions & { ifExists?: 'replace' | undefined }
  ): Promise<UploadedFile>
  async uploadFile(
    projectId: string,
    localPath: string,
    destinationFolderPath: string | undefined,
    destinationName: string | undefined,
    options: UploadFileOptions
  ): Promise<UploadedFile | SkippedUpload>
  async uploadFile(
    projectId: string,
    localPath: string,
    destinationFolderPath = '',
    destinationName?: string,
    options: UploadFileOptions = {}
  ): Promise<UploadedFile | SkippedUpload> {
    this.#policy.assertProject(projectId)
    this.#policy.assertEffect('overleaf-write')
    const bytes = await readFile(await this.#policy.resolveLocalRead(localPath)).catch((error: unknown) => {
      throw localFileFailure(error, 'read')
    })
    const name = destinationName ?? basename(localPath)
    validateName(name)
    const folderPath = destinationFolderPath === '' ? '' : normalizeProjectPath(destinationFolderPath)
    const path = folderPath === '' ? name : normalizeProjectPath(posix.join(folderPath, name))
    const localHash = gitBlobHash(bytes)

    const result = await this.#connections.withConnection(
      projectId,
      async connection =>
        await connection.queue.run(async () => {
          const folderId = resolveFolderId(connection, folderPath)
          // Captured before the upload, because afterwards the entity always exists.
          const existing = connection.getTree().find(entity => entity.path === path)
          if (existing !== undefined && options.ifExists === 'skip') {
            if (existing.type === 'folder') {
              throw new McpError('INVALID_ARGUMENT', `The project holds a folder at ${path}.`)
            }
            const skipped: SkippedUpload = { path, skipped: true, entityId: existing.id, entityType: existing.type }
            return skipped
          }
          this.#checkReplacement(path, existing, options)
          const replaced = existing !== undefined
          const form = new FormData()
          form.append('qqfile', new Blob([bytes]), name)
          form.append('name', name)
          let raw: unknown
          try {
            raw = await this.#http.postForm(
              `/project/${encodeURIComponent(projectId)}/upload?folder_id=${encodeURIComponent(folderId)}`,
              form
            )
          } catch (error) {
            // Every Overleaf upload rejection is a 422 carrying a machine-readable code.
            if (error instanceof McpError && (error.details as { status?: number } | undefined)?.status === 422) {
              throw uploadFailure((error.details as { overleafError?: string }).overleafError)
            }
            throw error
          }
          const body = parseUploadResponse(raw)
          if (body.success === false) throw uploadFailure(body.error)
          const entityType = body.entity_type === 'doc' || body.entity_type === 'file' ? body.entity_type : undefined
          // Only binary file entities have a hash; Overleaf stores none for documents.
          const hash = body.hash ?? (entityType === undefined || entityType === 'file' ? localHash : undefined)
          // Only a document replacing a document goes through Overleaf's diff, which tracks it.
          const tracked = existing?.type === 'doc' && (entityType ?? 'doc') === 'doc' && connection.trackChangesActive
          const uploaded: UploadedFile = {
            ...(typeof body.entity_id === 'string' ? { entityId: body.entity_id } : {}),
            ...(entityType === undefined ? {} : { entityType }),
            path,
            replaced,
            ...(hash === undefined ? {} : { hash }),
            trackChangesActive: connection.trackChangesActive,
            writeMode: tracked ? 'tracked' : 'untracked',
          }
          return uploaded
        })
    )
    if (options.keepConnection !== true) await this.#connections.invalidate(projectId)
    return result
  }

  /**
   * Decides, from the tree just read inside the upload's queue job, whether replacing what is at
   * the path was asked for, before anything is sent.
   */
  #checkReplacement(path: string, existing: ProjectEntity | undefined, options: UploadFileOptions): void {
    if (options.expectedHash !== undefined && (existing?.type !== 'file' || existing.hash !== options.expectedHash)) {
      throw new McpError(
        'REMOTE_DRIFT',
        existing === undefined
          ? `Nothing is at ${path}, so it does not match expectedHash. Nothing was uploaded; read get_project_tree again.`
          : existing.type === 'file'
            ? `The binary file at ${path} no longer has expectedHash; it changed since it was read. Nothing was uploaded; read get_project_tree again.`
            : `A ${describeEntity(existing)}, which has no hash, is at ${path}. Nothing was uploaded; read get_project_tree again.`,
        { details: { changed: 'remote' } }
      )
    }
    if (existing === undefined || existing.type === 'folder') return
    if (options.overwrite === false) {
      throw new McpError(
        'CONFIRMATION_MISMATCH',
        `The project already holds a ${describeEntity(existing)} at ${path}, and overwrite is false. Nothing was uploaded.`
      )
    }
    if (existing.type === 'doc') {
      // Replacing a document this way has no revision check.
      this.#policy.assertEffect('unchecked-replace')
      if (options.uncheckedDocumentReplace !== true) {
        throw new McpError(
          'INVALID_ARGUMENT',
          `The project already holds a text document at ${path}. Replacing it by upload is a blind write with no revision check: use read_file, then write_file with localPath, to replace it with one, or pass uncheckedDocumentReplace: true when nobody else is editing it. Nothing was uploaded.`,
          { details: { missing: 'uncheckedDocumentReplace' } }
        )
      }
    } else if (options.overwrite !== true && options.expectedHash === undefined) {
      throw new McpError(
        'CONFIRMATION_MISMATCH',
        `The project already holds a binary file at ${path}. Pass overwrite: true, or expectedHash from get_project_tree, to replace it. Nothing was uploaded.`,
        { details: { missing: 'overwrite' } }
      )
    }
  }

  async downloadFile(
    projectId: string,
    filePath: string,
    localPath: string,
    overwrite = false
  ): Promise<{ bytes: number; localPath: string }> {
    this.#policy.assertProject(projectId)
    this.#policy.assertEffect('overleaf-read')
    // Checked before anything is fetched, so a refused path costs no request.
    const writePath = await this.#policy.resolveLocalWrite(localPath)
    // lstat, so a symbolic link here counts as existing, as it does for the 'wx' write below.
    const existing = await lstat(writePath).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw localFileFailure(error, 'written')
    })
    // A link is followed for this check alone; a dangling one still counts as existing above.
    const followed = existing?.isSymbolicLink() === true ? await stat(writePath).catch(() => undefined) : existing
    if (followed?.isDirectory() === true) {
      throw new McpError('INVALID_ARGUMENT', `${localPath} is a folder; name the file to write.`)
    }
    if (existing !== undefined && !overwrite) throw localFileExists(localPath)
    // An existing file is replaced through a new one beside it, never truncated in place. A link
    // is replaced at the file it leads to, which is where the policy judged the write.
    let replaced: string | undefined
    if (followed?.isFile() === true) {
      replaced =
        existing?.isSymbolicLink() === true
          ? await realpath(writePath).catch((error: unknown) => {
              throw localFileFailure(error, 'written')
            })
          : writePath
    }
    if (existing === undefined || replaced !== undefined) {
      // The folder must exist and be writable; the write below stays the final word.
      await access(dirname(replaced ?? writePath), constants.W_OK).catch((error: unknown) => {
        throw localFileFailure(error, 'written')
      })
    }
    const bytes = await this.#fetchBytes(projectId, filePath)
    try {
      if (replaced !== undefined) await replaceFileAtomically(replaced, bytes, followed?.mode)
      // 'wx' fails rather than truncating a file that appeared since the check above.
      else await writeFile(writePath, bytes, overwrite ? undefined : { flag: 'wx' })
    } catch (error) {
      if (replaced === undefined && (error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw localFileExists(localPath, error)
      }
      throw localFileFailure(error, 'written')
    }
    return { bytes: bytes.byteLength, localPath }
  }

  /**
   * The bytes of a project file, held in memory and never written anywhere, for a check that reads
   * an uploaded or linked file, such as a reference manager's `.bib`.
   */
  async readFileBytes(projectId: string, filePath: string): Promise<Uint8Array> {
    this.#policy.assertProject(projectId)
    this.#policy.assertEffect('overleaf-read')
    return await this.#fetchBytes(projectId, filePath)
  }

  async #fetchBytes(projectId: string, filePath: string): Promise<Uint8Array> {
    return await this.#connections.withConnection(
      projectId,
      async connection =>
        await connection.queue.run(async () => {
          const entity = resolveProjectPath(connection.getTree(), filePath)
          if (entity.type === 'folder') {
            throw new McpError('INVALID_ARGUMENT', 'Folders cannot be downloaded with download_file.')
          }
          const project = encodeURIComponent(projectId)
          const route =
            entity.type === 'doc'
              ? `/Project/${project}/doc/${encodeURIComponent(entity.id)}/download`
              : `/Project/${project}/file/${encodeURIComponent(entity.id)}`
          return await this.#http.getBytes(route)
        })
    )
  }
}
