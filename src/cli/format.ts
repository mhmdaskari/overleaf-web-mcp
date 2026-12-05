import type { ErrorCode } from '../contracts/error-codes.js'
import type { OperationName } from '../contracts/operations.js'
import { McpError } from '../core/errors.js'
import type { CapabilitiesReport } from './capabilities.js'
import { usageError } from './commands.js'
import type { DoctorReport } from './doctor.js'

export type CliFormat = 'json' | 'text'

export const CLI_FORMAT_ENV = 'OVERLEAF_CLI_FORMAT'

/**
 * Parses the value passed to `--format`. Strict exact match; never echoes the invalid value.
 */
export function parseCliFormatFlag(value: string): CliFormat {
  if (value === 'json' || value === 'text') return value
  throw usageError('--format must be json or text.')
}

/**
 * Reads `OVERLEAF_CLI_FORMAT` for operation commands. Unset or blank defaults to `'json'`;
 * any other value fails with `INVALID_ARGUMENT` without repeating the value.
 */
export function readCliFormat(env: NodeJS.ProcessEnv | undefined): CliFormat {
  const raw = env?.[CLI_FORMAT_ENV]
  if (raw === undefined) return 'json'
  const trimmed = raw.trim()
  if (trimmed === '') return 'json'
  if (trimmed === 'json' || trimmed === 'text') return trimmed
  throw new McpError('INVALID_ARGUMENT', `${CLI_FORMAT_ENV} must be json or text.`)
}

/**
 * Returns the format named by `OVERLEAF_CLI_FORMAT` when valid, or `undefined` when unset, blank,
 * or invalid. Used only to choose how to render an error when parsing or env validation fails.
 */
export function safeReadCliFormat(env: NodeJS.ProcessEnv | undefined): CliFormat | undefined {
  const raw = env?.[CLI_FORMAT_ENV]
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (trimmed === 'json' || trimmed === 'text') return trimmed
  return undefined
}

/**
 * Inspects option tokens before `--` for a valid `--format json|text` or `--format=json|text`
 * flag (last valid wins; invalid values are ignored) so usage errors honor an explicit format.
 */
export function peekFormatFromArgv(argv: readonly string[]): CliFormat | undefined {
  const end = argv.indexOf('--')
  const head = end === -1 ? argv : argv.slice(0, end)
  let found: CliFormat | undefined
  for (let index = 0; index < head.length; index += 1) {
    const token = head[index]
    if (token === '--format') {
      const next = head[index + 1]
      if (next === 'json' || next === 'text') {
        found = next
        index += 1
      }
    } else if (token === '--format=json') {
      found = 'json'
    } else if (token === '--format=text') {
      found = 'text'
    }
  }
  return found
}

const EXIT_5_HINT =
  'do not re-run this command; check the document or project tree first to see whether the change applied.'

/**
 * Default advice per error code, taken from `docs/safety.md`. Hints never name a confirm
 * parameter or anything that supplies a confirmation on the caller's behalf.
 */
export const DEFAULT_ERROR_HINTS: Record<ErrorCode, string> = {
  AUTH_EXPIRED: 'run `overleaf-web-mcp login` to sign in again.',
  PERMISSION_DENIED: 'check your access level on this project; this account does not have permission for this action.',
  NOT_FOUND: 'check the project tree with `overleaf-web-mcp tree` or verify the id and path.',
  REVISION_CONFLICT:
    'read the document again to get its current revision, reconcile any changes, and write with the new revision.',
  PROTOCOL_UNSUPPORTED: 'read again or run `overleaf-web-mcp doctor` to check deployment compatibility.',
  UPDATE_TOO_LARGE: 'split the change into smaller writes, each against a fresh revision.',
  DOC_TOO_LARGE: 'split the document content across smaller files.',
  TIMEOUT:
    'the read timed out with nothing changed; wait a moment and try again, or raise OVERLEAF_REQUEST_TIMEOUT_MS.',
  OUTCOME_UNKNOWN: EXIT_5_HINT,
  COMPILE_FAILED: 'inspect the compile status and project sources before compiling again.',
  COMPILE_RATE_LIMITED: 'wait for the rate limit window (see retryAfterMs if shown), then compile once more.',
  COMPILE_UNAVAILABLE: "Overleaf's compile service is unavailable right now; wait and try again later.",
  COMPILE_TIMEOUT: 'try `--draft` or `--stop-on-first-error`, or simplify the document before compiling again.',
  NO_BUILD: 'run `overleaf-web-mcp compile run` first, or pass `--build-ref` from an earlier compile.',
  BUILD_NOT_FOUND: "Overleaf no longer keeps that build's output; run `overleaf-web-mcp compile run` again.",
  PARTIAL_CLEANUP: 'inspect the project and finish cleaning up what remains by hand.',
  INVALID_ARGUMENT:
    'fix the command arguments; run `overleaf-web-mcp --help` or `overleaf-web-mcp schema <tool> --input`.',
  CONFIRMATION_MISMATCH:
    're-read the target path, name, or plan and pass the required verification value verbatim after checking it.',
  RATE_LIMITED: 'wait at least retryAfterMs (or a minute if omitted), then try once more.',
  REMOTE_DRIFT: 'run `overleaf-web-mcp sync plan` or `overleaf-web-mcp tree` again and review what changed.',
  PATH_OUTSIDE_ROOT: 'use a local path inside the allowed directories.',
  POLICY_DENIED: 'this project or action is blocked by the access policy; check `overleaf-web-mcp capabilities`.',
  REMOTE_ERROR:
    'check Overleaf availability; retry only if this was a read-only call, otherwise inspect the project first.',
  TRANSIENT_FAILURE: 'the read failed transiently with nothing changed; wait a moment and try again.',
  REVIEW_UNSUPPORTED: 'do not retry; decide these tracked changes in the Overleaf web editor.',
  INCLUDE_CYCLE:
    'fix the cyclic \\input/\\include directive shown in details.chain, or read files individually without following includes.',
  INCLUDE_DEPTH_EXCEEDED: 'pass a larger maxDepth (up to 32) or start from a file further down the include tree.',
}

function isPartlyApplied(details: Record<string, unknown> | undefined): boolean {
  const applied = details?.applied
  return details?.created === true || (Array.isArray(applied) && applied.length > 0)
}

function specificHint(error: McpError, exitCode: number): string | undefined {
  const details = error.details
  const kind = typeof details?.kind === 'string' ? details.kind : undefined
  const reason = typeof details?.reason === 'string' ? details.reason : undefined
  const outcome = typeof details?.outcome === 'string' ? details.outcome : undefined

  switch (error.code) {
    case 'AUTH_EXPIRED':
      if (reason === 'sign_in_in_progress') {
        return 'finish signing in using the browser window that is already open, or wait for it to close before trying again.'
      }
      return undefined
    case 'PERMISSION_DENIED':
      if (reason === 'not_authorized' || reason === 'unauthorized') {
        return 'check your access level on this project and check `overleaf-web-mcp call auth_status` in case your session expired.'
      }
      if (details?.accessLevel === 'review' && details?.required === 'edit') {
        return 'check your project access level; a review-only collaborator can write text only as tracked changes (`writeMode: "tracked"` in the request, or `--tracked` on `files write` and `sync apply`).'
      }
      if (details?.accessLevel === 'readOnly') {
        return 'a read-only collaborator cannot edit document text (even with tracked changes) and needs higher project access.'
      }
      return undefined
    case 'NOT_FOUND':
      if (reason === 'project_not_found') return 'check the project id with `overleaf-web-mcp projects list`.'
      if (reason === 'no_display') {
        return 'run `overleaf-web-mcp login` on a machine with a desktop display so a browser window can open.'
      }
      if (Array.isArray(details?.missingChangeIds)) {
        return 'list tracked changes again with `overleaf-web-mcp tracked-changes list`; some ids are no longer active.'
      }
      if (details?.errno === 'ENOENT') return 'check that the local file or folder path exists.'
      return undefined
    case 'PROTOCOL_UNSUPPORTED':
      if (kind === 'applied_untracked') {
        return 'the edit is live as an untracked change and was not reverted; read and review the document before writing again.'
      }
      if (typeof details?.actual === 'number') {
        return 'check OVERLEAF_PROTOCOL_VERSIONS or run `overleaf-web-mcp doctor` to inspect deployment compatibility.'
      }
      if (kind === 'response_shape') {
        return 'run `overleaf-web-mcp doctor` to check whether Overleaf changed the response shape this release expects.'
      }
      return undefined
    case 'DOC_TOO_LARGE':
      if (kind === 'flattened') {
        return 'start from a file further down the include tree, or read included files one at a time with `overleaf-web-mcp files read`.'
      }
      if (kind === 'includes') {
        return 'start from a file further down the include tree, or read included files individually.'
      }
      return undefined
    case 'TIMEOUT':
      if (outcome === 'not_applied') {
        return 'nothing was applied; read the document again for a fresh revision before trying again.'
      }
      return undefined
    case 'COMPILE_FAILED':
      if (typeof details?.buildRef === 'string') {
        return 'inspect the compile status and read the log with `overleaf-web-mcp compile log` using this buildRef.'
      }
      return undefined
    case 'COMPILE_TIMEOUT':
      if (typeof details?.buildRef === 'string') {
        return 'read the partial log with `overleaf-web-mcp compile log`, or try `--draft` or `--stop-on-first-error`.'
      }
      return undefined
    case 'INVALID_ARGUMENT':
      if (kind === 'edit_not_found') {
        return "read the file again and check the edit's oldText; it did not match the document at this revision."
      }
      if (kind === 'edit_ambiguous') {
        return 'include more surrounding context in oldText so it matches exactly once.'
      }
      if (kind === 'spans_files') {
        return 'this section spans multiple files; edit each file directly with `overleaf-web-mcp files write`.'
      }
      if (kind === 'binary_file') return 'this operation only works on text documents, not binary files.'
      if (kind === 'version_ahead') return 'pass a version at or before currentVersion from project history.'
      if (kind === 'no_history') return 'this project has no recorded history yet.'
      if (kind === 'tag_name_taken') return 'choose a different tag name or edit the existing tag.'
      if (kind === 'cross_origin') {
        return 'check OVERLEAF_BASE_URL; the request resolved outside that origin and nothing was sent.'
      }
      if (Array.isArray(details?.overlappingChangeIds)) {
        return 'include every overlapping change id together; list changes again with `overleaf-web-mcp tracked-changes list`.'
      }
      if (Array.isArray(details?.duplicateChangeIds)) return 'pass each change id only once.'
      if (typeof details?.line === 'number') {
        return 'replace characters outside the Basic Multilingual Plane (such as emoji) with LaTeX commands before writing.'
      }
      if (Array.isArray(details?.unknownKeys) || Array.isArray(details?.issues)) {
        return 'check the parameter names and types with `overleaf-web-mcp schema <tool> --input`.'
      }
      if (typeof details?.errno === 'string') return 'check that the local file path exists and is readable.'
      if (typeof details?.missing === 'string') {
        return 'to replace a text document safely, read it first and use `overleaf-web-mcp files write`.'
      }
      return undefined
    case 'RATE_LIMITED':
      if (reason === 'join_rate_limited') {
        return 'too many project joins in a short time; wait a minute before trying again.'
      }
      return undefined
    case 'REMOTE_DRIFT':
      if (details?.changed === 'local') {
        return 'the local folder changed since the plan; run `overleaf-web-mcp sync plan` again and review the new plan.'
      }
      if (details?.changed === 'remote') {
        return 'the Overleaf project changed since the plan; run `overleaf-web-mcp sync plan` again and review the changes.'
      }
      if (details?.changed === 'both') {
        return 'both the local folder and Overleaf project changed since the plan; run `overleaf-web-mcp sync plan` again.'
      }
      return undefined
    case 'PATH_OUTSIDE_ROOT':
      if (kind === 'session_files') {
        return 'choose a local path that is not inside the saved session or browser profile directory.'
      }
      if (kind === 'outside_folder') {
        return 'remove the symbolic link pointing outside the folder, or exclude it with `--ignore`.'
      }
      if (kind === 'outside_read_roots') return 'use a local path inside OVERLEAF_LOCAL_READ_ROOTS.'
      if (kind === 'outside_write_roots') return 'use a local path inside OVERLEAF_LOCAL_WRITE_ROOTS.'
      return undefined
    case 'POLICY_DENIED':
      if (typeof details?.effect === 'string') {
        return 'this effect is blocked by OVERLEAF_ALLOWED_EFFECTS; see `overleaf-web-mcp capabilities`, and ask whoever configured the policy rather than working around it.'
      }
      return undefined
    case 'REVIEW_UNSUPPORTED':
      if (kind === 'feature_disabled') {
        return "track changes is not enabled for this project's plan or deployment; decide changes in the Overleaf web editor."
      }
      if (kind === 'route_unavailable' || kind === 'document_protocol') {
        return 'this Overleaf deployment cannot decide tracked changes for this document here; decide them in the Overleaf web editor.'
      }
      return undefined
    case 'REMOTE_ERROR':
      if (outcome === 'not_applied') {
        return 'nothing was applied; read the document again for a fresh revision before trying again.'
      }
      if (kind === 'network') {
        if (exitCode === 7) return 'check network connectivity and proxy settings, then try again.'
        return 'check network connectivity and proxy settings; the request may have reached Overleaf, so inspect the project before running it again.'
      }
      if (kind === 'cross_origin') return 'check OVERLEAF_BASE_URL; Overleaf redirected to another origin.'
      return undefined
    default:
      return undefined
  }
}

/**
 * Returns fixed, actionable advice for a failed command. Exit 5 and unknown outcomes always warn
 * not to re-run and to check the project first; partly applied calls warn to inspect before acting.
 */
export function hintForError(error: McpError, exitCode: number): string {
  if (exitCode === 5 || error.code === 'OUTCOME_UNKNOWN' || error.details?.outcome === 'unknown') {
    return EXIT_5_HINT
  }
  if (isPartlyApplied(error.details)) {
    if (error.code === 'AUTH_EXPIRED') {
      return 'run `overleaf-web-mcp login` first, then inspect the document or project before acting; part of this call already applied, so do not re-run it as a whole.'
    }
    if (error.details?.created === true) {
      return 'the document was already created; read it with `overleaf-web-mcp files read` and update it instead of creating it again.'
    }
    return 'some changes were already stored (see details.applied); inspect the project before applying only what remains.'
  }
  return specificHint(error, exitCode) ?? DEFAULT_ERROR_HINTS[error.code]
}

function isDetailPrimitive(value: unknown): value is string | number | boolean | bigint {
  return (
    typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint'
  )
}

function safeJsonStringify(value: unknown): string {
  try {
    const serialized = JSON.stringify(value)
    return serialized === undefined ? '[unserializable]' : serialized
  } catch {
    return '[unserializable]'
  }
}

function formatDetailValue(value: unknown): string {
  if (isDetailPrimitive(value)) return String(value)
  if (value === null) return 'null'
  if (typeof value === 'symbol') return String(value)
  if (typeof value === 'function') return '[Function]'
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]'
    try {
      const parts: string[] = []
      let allPrimitives = true
      for (let index = 0; index < value.length; index += 1) {
        if (!(index in value)) {
          allPrimitives = false
          break
        }
        const item: unknown = value[index]
        if (!isDetailPrimitive(item)) {
          allPrimitives = false
          break
        }
        parts.push(String(item))
      }
      if (allPrimitives) return parts.join(', ')
    } catch {
      return '[unserializable]'
    }
    return safeJsonStringify(value)
  }
  return safeJsonStringify(value)
}

/**
 * Formats an error block for stderr in text mode. The message and `details` values pass through
 * `singleLine`, as rendered results do, so no value can carry a terminal control sequence.
 */
export function formatErrorText(error: McpError, exitCode: number): string {
  const lines = [`error: ${singleLine(error.message)} (${error.code}, exit ${exitCode})`]
  if (error.details !== undefined) {
    for (const [key, value] of Object.entries(error.details)) {
      if (value === undefined) continue
      lines.push(`  ${singleLine(key)}: ${singleLine(formatDetailValue(value))}`)
    }
  }
  lines.push(`hint: ${hintForError(error, exitCode)}`)
  return `${lines.join('\n')}\n`
}

/** Formats a single `--progress` line for stderr in text mode. */
export function formatProgressText(progress: number, total: number, message: string): string {
  return `[${progress}/${total}] ${singleLine(message)}\n`
}

/** Formats `doctor` as one check per line, with ids, statuses, and error codes only. */
export function formatDoctorText(report: DoctorReport): string {
  const lines = report.checks.map(check => {
    const status = check.status.padEnd(11)
    return check.code === undefined ? `${status} ${check.id}` : `${status} ${check.id} (${check.code})`
  })
  return `${lines.join('\n')}\n`
}

/** Formats `capabilities` as one check/entry per line without exposing any session path. */
export function formatCapabilitiesText(report: CapabilitiesReport): string {
  const blocked = report.operations.filter(operation => operation.blockedEffects.length > 0)
  const lines = [
    `version: ${report.version}`,
    `backend: ${report.backend.kind}`,
    `backend.liveRevisions: ${report.backend.liveRevisions}`,
    `backend.trackedWrites: ${report.backend.trackedWrites}`,
    `backend.review.list: ${report.backend.review.list}`,
    `backend.review.decide: ${String(report.backend.review.decide)}`,
    `backend.comments: ${report.backend.comments}`,
    `backend.compile: ${report.backend.compile}`,
    `backend.history: ${report.backend.history}`,
    `operations: ${report.operations.length} (${blocked.length} blocked)`,
    ...blocked.map(operation => `  blocked: ${operation.name} (${operation.blockedEffects.join(', ')})`),
    `toolsets: ${report.toolsets.length === 0 ? 'none' : report.toolsets.join(', ')}`,
    `policy.projectsRestricted: ${report.policy.projectsRestricted}`,
    `policy.effectsRestricted: ${report.policy.effectsRestricted}`,
    `policy.localReadRestricted: ${report.policy.localReadRestricted}`,
    `policy.localWriteRestricted: ${report.policy.localWriteRestricted}`,
    `project.projectId: ${report.project.projectId}`,
    `project.allowedByPolicy: ${String(report.project.allowedByPolicy)}`,
    `project.accessLevel: ${report.project.accessLevel}`,
    `project.archived: ${String(report.project.archived)}`,
    `project.trashed: ${String(report.project.trashed)}`,
  ]
  return `${lines.join('\n')}\n`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** C0 controls other than tab and newline, DEL, and C1 controls: what a terminal may act on. */
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu

/**
 * Replaces every control character a terminal could act on (escape sequences, carriage returns,
 * bells) with U+FFFD, so a project name, comment, or preview written by a collaborator cannot
 * rewrite the screen. Only `files read` and `compile log` print remote text unchanged.
 */
function sanitizeControls(text: string): string {
  return text.replace(CONTROL_CHARACTERS, '\uFFFD')
}

/** One display line of remote text: line breaks and tabs folded to spaces, controls replaced. */
function singleLine(text: string): string {
  return sanitizeControls(text.replace(/[\r\n\t]+/gu, ' ').trim())
}

function nonEmptyLine(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = singleLine(value)
  return text === '' ? undefined : text
}

/** Aligns rows into columns two spaces apart; the last column is not padded. */
function renderTable(rows: string[][]): string[] {
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map(row => row[column]!.length)))
  return rows.map(row =>
    row.map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column]!))).join('  ')
  )
}

function projectStatus(archived: boolean, trashed: boolean): string {
  if (archived && trashed) return 'archived, trashed'
  if (archived) return 'archived'
  if (trashed) return 'trashed'
  return '-'
}

function formatProjectsList(result: unknown): string | undefined {
  if (!isRecord(result) || !Array.isArray(result.projects)) return undefined
  if (result.totalMatched !== undefined && typeof result.totalMatched !== 'number') return undefined
  const rows: Array<{ cells: string[]; tags: string }> = []
  let anyTags = false
  for (const item of result.projects) {
    if (
      !isRecord(item) ||
      typeof item.id !== 'string' ||
      typeof item.name !== 'string' ||
      typeof item.archived !== 'boolean' ||
      typeof item.trashed !== 'boolean'
    ) {
      return undefined
    }
    if (item.lastUpdated !== undefined && typeof item.lastUpdated !== 'string') return undefined
    const tagNames: string[] = []
    if (item.tags !== undefined) {
      if (!Array.isArray(item.tags)) return undefined
      for (const tag of item.tags) {
        if (!isRecord(tag) || typeof tag.name !== 'string') return undefined
        tagNames.push(singleLine(tag.name))
      }
    }
    if (tagNames.length > 0) anyTags = true
    rows.push({
      cells: [
        singleLine(item.name),
        singleLine(item.id),
        projectStatus(item.archived, item.trashed),
        item.lastUpdated === undefined ? '-' : singleLine(item.lastUpdated),
      ],
      tags: tagNames.length === 0 ? '-' : tagNames.join(', '),
    })
  }
  if (rows.length === 0) return 'No projects.\n'
  const header = ['NAME', 'ID', 'STATUS', 'LAST UPDATED']
  const table = anyTags
    ? [[...header, 'TAGS'], ...rows.map(row => [...row.cells, row.tags])]
    : [header, ...rows.map(row => row.cells)]
  const lines = renderTable(table)
  if (typeof result.totalMatched === 'number' && result.totalMatched > rows.length) {
    lines.push(`showing ${rows.length} of ${result.totalMatched}; pass --limit`)
  }
  return `${lines.join('\n')}\n`
}

interface TreeNode {
  name: string
  isFolder: boolean
  isRootDoc: boolean
  children: Map<string, TreeNode>
}

function compareTreeNodes(left: TreeNode, right: TreeNode): number {
  if (left.isFolder !== right.isFolder) return left.isFolder ? -1 : 1
  if (left.name < right.name) return -1
  if (left.name > right.name) return 1
  return 0
}

function renderTreeNodes(nodes: Map<string, TreeNode>, depth: number, lines: string[]): void {
  const sorted = [...nodes.values()].sort(compareTreeNodes)
  const indent = '  '.repeat(depth)
  for (const node of sorted) {
    const suffix = `${node.isFolder ? '/' : ''}${node.isRootDoc ? ' (root)' : ''}`
    lines.push(`${indent}${singleLine(node.name)}${suffix}`)
    if (node.children.size > 0) renderTreeNodes(node.children, depth + 1, lines)
  }
}

function formatProjectTree(result: unknown): string | undefined {
  if (!isRecord(result) || !Array.isArray(result.entities)) return undefined
  if (result.rootDocPath !== undefined && typeof result.rootDocPath !== 'string') return undefined
  const rootDocPath = result.rootDocPath
  const root = new Map<string, TreeNode>()

  for (const item of result.entities) {
    if (
      !isRecord(item) ||
      typeof item.path !== 'string' ||
      typeof item.name !== 'string' ||
      (item.type !== 'doc' && item.type !== 'file' && item.type !== 'folder')
    ) {
      return undefined
    }
    const segments = item.path.split('/').filter(segment => segment.length > 0)
    if (segments.length === 0) continue
    let level = root
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index]!
      const isLast = index === segments.length - 1
      let node = level.get(segment)
      if (node === undefined) {
        node = {
          name: segment,
          isFolder: isLast ? item.type === 'folder' : true,
          isRootDoc: false,
          children: new Map(),
        }
        level.set(segment, node)
      } else if (!isLast || item.type === 'folder') {
        node.isFolder = true
      }
      if (isLast && rootDocPath !== undefined && item.path === rootDocPath) {
        node.isRootDoc = true
      }
      level = node.children
    }
  }

  if (root.size === 0) return '(empty project)\n'
  const lines: string[] = []
  renderTreeNodes(root, 0, lines)
  return `${lines.join('\n')}\n`
}

function formatReadFile(result: unknown): string | undefined {
  if (!isRecord(result) || typeof result.content !== 'string') return undefined
  return result.content
}

function formatSearchProject(result: unknown): string | undefined {
  if (!isRecord(result) || !Array.isArray(result.matches)) return undefined
  const lines: string[] = []
  for (const item of result.matches) {
    if (
      !isRecord(item) ||
      typeof item.filePath !== 'string' ||
      typeof item.line !== 'number' ||
      typeof item.preview !== 'string'
    ) {
      return undefined
    }
    lines.push(`${singleLine(item.filePath)}:${item.line}: ${singleLine(item.preview)}`)
  }
  if (lines.length === 0) {
    return result.truncated === true ? 'No matches (search truncated; not all files were searched).\n' : 'No matches.\n'
  }
  if (result.truncated === true) {
    if (typeof result.totalMatches !== 'number') {
      lines.push('... truncated')
    } else if (result.totalMatches > lines.length) {
      lines.push(`... truncated (showing ${lines.length} of ${result.totalMatches} matches)`)
    } else {
      // Every match found is shown; the cut came from documents that were never read.
      lines.push('... truncated (not all files were searched)')
    }
  }
  return `${lines.join('\n')}\n`
}

function formatCommentsList(result: unknown): string | undefined {
  if (!isRecord(result) || !Array.isArray(result.threads)) return undefined
  const lines: string[] = []
  for (const thread of result.threads) {
    if (
      !isRecord(thread) ||
      typeof thread.id !== 'string' ||
      (thread.status !== 'open' && thread.status !== 'resolved') ||
      !Array.isArray(thread.messages)
    ) {
      return undefined
    }
    let location = ''
    const filePath = nonEmptyLine(thread.filePath)
    if (filePath !== undefined) {
      const start = isRecord(thread.start) && typeof thread.start.line === 'number' ? `:${thread.start.line}` : ''
      location = ` ${filePath}${start}`
    } else if (thread.unlocated === true) {
      location = ' unlocated'
    }

    const first: unknown = thread.messages[0]
    if (first === undefined) {
      lines.push(`[${thread.status}]${location} ${singleLine(thread.id)} (no messages)`)
      continue
    }
    if (!isRecord(first) || typeof first.content !== 'string') return undefined
    const author =
      isRecord(first.author) && typeof first.author.displayName === 'string' && first.author.displayName.trim() !== ''
        ? singleLine(first.author.displayName)
        : 'unknown'
    const replyCount = thread.messages.length - 1
    const replies = replyCount > 0 ? ` (+${replyCount} ${replyCount === 1 ? 'reply' : 'replies'})` : ''
    lines.push(
      `[${thread.status}]${location} ${singleLine(thread.id)} (${author}): ${singleLine(first.content)}${replies}`
    )
  }
  if (lines.length === 0) return 'No comments.\n'
  return `${lines.join('\n')}\n`
}

function formatCompileLog(result: unknown, input?: Record<string, unknown>): string | undefined {
  if (!isRecord(result) || typeof result.log !== 'string' || !Array.isArray(result.errorLines)) return undefined
  const truncated = result.truncated === true ? '... truncated\n' : ''
  // The log itself is printed unchanged, as `files read` prints a document.
  const rawLines = result.log.split(/\r\n|\r|\n/u)
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop()
  if (rawLines.some(line => line.trim().length > 0)) {
    return `${rawLines.join('\n')}\n${truncated}`
  }
  if (result.errorLines.length > 0) {
    const lines: string[] = []
    for (const entry of result.errorLines) {
      if (!isRecord(entry) || typeof entry.line !== 'number' || typeof entry.text !== 'string') return undefined
      lines.push(`${entry.line}: ${singleLine(entry.text)}`)
    }
    return `${lines.join('\n')}\n${truncated}`
  }
  return `${input?.format === 'errors-only' ? 'No errors.' : 'No log output.'}\n${truncated}`
}

function writeMeta(parts: Array<string | undefined>): string {
  return parts.filter((part): part is string => part !== undefined).join(', ')
}

function formatDocumentWrite(
  verb: 'Wrote' | 'Created',
  result: unknown,
  input?: Record<string, unknown>
): string | undefined {
  if (
    !isRecord(result) ||
    typeof result.revision !== 'string' ||
    (result.writeMode !== 'tracked' && result.writeMode !== 'untracked')
  ) {
    return undefined
  }
  const target = nonEmptyLine(input?.filePath) ?? 'document'
  const meta = writeMeta([
    result.writeMode === 'tracked' ? 'tracked' : undefined,
    result.recoveredAfterTimeout === true ? 'recovered after timeout' : undefined,
    `revision ${result.revision}`,
  ])
  return `${verb} ${target} (${meta}).\n`
}

function formatWriteSection(result: unknown, input?: Record<string, unknown>): string | undefined {
  if (
    !isRecord(result) ||
    typeof result.revision !== 'string' ||
    (result.writeMode !== 'tracked' && result.writeMode !== 'untracked')
  ) {
    return undefined
  }
  const file = nonEmptyLine(result.filePath) ?? nonEmptyLine(input?.filePath)
  const section = nonEmptyLine(input?.sectionId)
  const label =
    file !== undefined && section !== undefined
      ? `section ${section} in ${file}`
      : file !== undefined
        ? `section in ${file}`
        : section !== undefined
          ? `section ${section}`
          : 'section'
  const meta = writeMeta([
    result.writeMode === 'tracked' ? 'tracked' : undefined,
    result.recoveredAfterTimeout === true ? 'recovered after timeout' : undefined,
    `revision ${result.revision}`,
  ])
  return `Updated ${label} (${meta}).\n`
}

function formatAddComment(result: unknown, input?: Record<string, unknown>): string | undefined {
  if (!isRecord(result) || typeof result.threadId !== 'string' || typeof result.revision !== 'string') return undefined
  const filePath = nonEmptyLine(input?.filePath)
  const onFile = filePath === undefined ? '' : ` on ${filePath}`
  const meta = writeMeta([
    result.recoveredAfterTimeout === true ? 'recovered after timeout' : undefined,
    `revision ${result.revision}`,
  ])
  return `Added comment thread ${singleLine(result.threadId)}${onFile} (${meta}).\n`
}

function formatSetCommentStatus(result: unknown): string | undefined {
  if (
    !isRecord(result) ||
    typeof result.threadId !== 'string' ||
    (result.status !== 'open' && result.status !== 'resolved') ||
    typeof result.revision !== 'string'
  ) {
    return undefined
  }
  const verb = result.status === 'resolved' ? 'Resolved' : 'Reopened'
  const meta = writeMeta([
    result.recoveredAfterTimeout === true ? 'recovered after timeout' : undefined,
    `revision ${result.revision}`,
  ])
  return `${verb} comment thread ${singleLine(result.threadId)} (${meta}).\n`
}

function formatManageTrackedChanges(result: unknown): string | undefined {
  if (
    !isRecord(result) ||
    (result.action !== 'accept' && result.action !== 'reject') ||
    typeof result.filePath !== 'string' ||
    !Array.isArray(result.changeIds) ||
    !result.changeIds.every(id => typeof id === 'string') ||
    typeof result.revision !== 'string' ||
    typeof result.remainingChangeCount !== 'number'
  ) {
    return undefined
  }
  const verb = result.action === 'accept' ? 'Accepted' : 'Rejected'
  const count = result.changeIds.length
  const noun = count === 1 ? 'tracked change' : 'tracked changes'
  const filePath = nonEmptyLine(result.filePath) ?? 'document'
  const meta = writeMeta([
    `${result.remainingChangeCount} remaining`,
    result.recoveredAfterTimeout === true ? 'recovered after timeout' : undefined,
    `revision ${result.revision}`,
  ])
  return `${verb} ${count} ${noun} in ${filePath} (${meta}).\n`
}

function formatManageHistory(result: unknown): string | undefined {
  if (
    !isRecord(result) ||
    result.action !== 'restore_file' ||
    typeof result.revision !== 'string' ||
    typeof result.filePath !== 'string' ||
    typeof result.version !== 'number'
  ) {
    return undefined
  }
  const filePath = nonEmptyLine(result.filePath) ?? 'document'
  const meta = writeMeta([
    result.recoveredAfterTimeout === true ? 'recovered after timeout' : undefined,
    `revision ${result.revision}`,
    result.contentMatches === false
      ? `text differs from version ${result.version}; read the file before editing`
      : undefined,
  ])
  return `Restored ${filePath} to version ${result.version} (${meta}).\n`
}

/**
 * Formats an operation result as plain text when the operation has a text renderer; returns
 * `undefined` for every other operation (or an off-schema shape) so the runner falls back to
 * exact JSON bytes.
 */
export function formatOperationResultText(
  tool: OperationName,
  result: unknown,
  input?: Record<string, unknown>
): string | undefined {
  switch (tool) {
    case 'list_projects':
      return formatProjectsList(result)
    case 'get_project_tree':
      return formatProjectTree(result)
    case 'read_file':
      return formatReadFile(result)
    case 'search_project':
      return formatSearchProject(result)
    case 'list_comments':
      return formatCommentsList(result)
    case 'get_compile_log':
      return formatCompileLog(result, input)
    case 'write_file':
      return formatDocumentWrite('Wrote', result, input)
    case 'create_file':
      return formatDocumentWrite('Created', result, input)
    case 'write_section':
      return formatWriteSection(result, input)
    case 'add_comment':
      return formatAddComment(result, input)
    case 'set_comment_status':
      return formatSetCommentStatus(result)
    case 'manage_tracked_changes':
      return formatManageTrackedChanges(result)
    case 'manage_history':
      return formatManageHistory(result)
    default:
      return undefined
  }
}
