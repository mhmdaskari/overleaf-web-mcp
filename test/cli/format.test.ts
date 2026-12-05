import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, test, vi } from 'vitest'

import { buildCapabilities } from '../../src/cli/capabilities.js'
import { DOCTOR_CHECK_IDS, type DoctorReport } from '../../src/cli/doctor.js'
import {
  DEFAULT_ERROR_HINTS,
  formatCapabilitiesText,
  formatDoctorText,
  formatErrorText,
  formatOperationResultText,
  formatProgressText,
  hintForError,
  parseCliFormatFlag,
  peekFormatFromArgv,
  readCliFormat,
  safeReadCliFormat,
} from '../../src/cli/format.js'
import { runCommandLine, runOperationCommand, type CliIo, type CliRuntime } from '../../src/cli/run.js'
import { readConfig } from '../../src/config.js'
import { ERROR_CODES, type ErrorCode } from '../../src/contracts/error-codes.js'
import { OPERATION_NAMES, type OperationName } from '../../src/contracts/operations.js'
import { McpError } from '../../src/core/errors.js'
import { assertUpdatePermitted } from '../../src/protocol/update-access.js'
import { fakeServiceRuntime } from '../helpers/fake-runtime.js'
import { INPUTS } from '../helpers/operation-inputs.js'
import { OUTPUTS } from '../helpers/operation-outputs.js'

/** What a terminal could act on: C0 controls other than tab and newline, DEL, and C1 controls. */
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL_BYTES = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u
/** An OSC 8 hyperlink, a screen clear, a bell, a carriage return, and a C1 CSI. */
const ESCAPES = '\u001b]8;;https://evil.test\u0007x\u001b]8;;\u0007\u001b[2J\u0007\r\u009b31m'

/** Hints must never name confirm parameters or suggest shortcuts that supply a confirm value. */
const FORBIDDEN_HINT =
  /--confirm|overwrite|confirmPath|confirmName|confirmCount|confirmDeleteCount|onConflict|unplanned|uncheckedDocumentReplace|--yes|--force/iu

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(async dir => await rm(dir, { recursive: true, force: true })))
})

function recorder() {
  const stdout: string[] = []
  const stderr: string[] = []
  const io: CliIo = {
    stdout: text => {
      stdout.push(text)
    },
    stderr: text => {
      stderr.push(text)
    },
    readStdin: async () => Buffer.from('', 'utf8'),
  }
  return { io, stdout: () => stdout.join(''), stderr: () => stderr.join('') }
}

async function runCli(
  argv: string[],
  options: { env?: NodeJS.ProcessEnv; runtime?: unknown; doctor?: Parameters<typeof runCommandLine>[2] } = {}
) {
  const runtime = (options.runtime ?? fakeServiceRuntime()) as CliRuntime
  const createRuntime = vi.fn(async () => runtime)
  const captured = recorder()
  const exitCode = await runCommandLine(argv, captured.io, {
    env: options.env ?? {},
    createRuntime,
    ...(options.doctor ?? {}),
  })
  return { exitCode, stdout: captured.stdout(), stderr: captured.stderr(), createRuntime }
}

describe('CLI format flag and OVERLEAF_CLI_FORMAT selection', () => {
  test('parseCliFormatFlag accepts only exact json or text and never echoes bad values', () => {
    expect(parseCliFormatFlag('json')).toBe('json')
    expect(parseCliFormatFlag('text')).toBe('text')
    for (const bad of ['xml', '', ' ', ' text ', 'TEXT', 'plain', 'secret-value-123']) {
      let caught: unknown
      try {
        parseCliFormatFlag(bad)
      } catch (error) {
        caught = error
      }
      expect(caught, JSON.stringify(bad)).toBeInstanceOf(McpError)
      const err = caught as McpError
      expect(err.code).toBe('INVALID_ARGUMENT')
      if (bad.trim() !== '') expect(err.message).not.toContain(bad)
    }
  })

  test('readCliFormat treats unset or blank as json and refuses unknown values without echoing them', () => {
    expect(readCliFormat(undefined)).toBe('json')
    expect(readCliFormat({})).toBe('json')
    for (const blank of ['', '   ', '\t', '\n']) {
      expect(readCliFormat({ OVERLEAF_CLI_FORMAT: blank })).toBe('json')
      expect(safeReadCliFormat({ OVERLEAF_CLI_FORMAT: blank })).toBeUndefined()
    }
    expect(readCliFormat({ OVERLEAF_CLI_FORMAT: 'json' })).toBe('json')
    expect(readCliFormat({ OVERLEAF_CLI_FORMAT: 'text' })).toBe('text')
    expect(safeReadCliFormat({ OVERLEAF_CLI_FORMAT: 'text' })).toBe('text')
    expect(safeReadCliFormat({ OVERLEAF_CLI_FORMAT: 'xml' })).toBeUndefined()

    for (const bad of ['xml', 'TEXT', 'yaml', 'secret-env-token']) {
      let caught: unknown
      try {
        readCliFormat({ OVERLEAF_CLI_FORMAT: bad })
      } catch (error) {
        caught = error
      }
      expect(caught, bad).toBeInstanceOf(McpError)
      const err = caught as McpError
      expect(err.code).toBe('INVALID_ARGUMENT')
      expect(err.message).toContain('OVERLEAF_CLI_FORMAT')
      expect(err.message).not.toContain(bad)
    }
  })

  test('peekFormatFromArgv scans tokens before -- with last valid winning', () => {
    expect(peekFormatFromArgv(['projects', 'list'])).toBeUndefined()
    expect(peekFormatFromArgv(['projects', 'list', '--format', 'text'])).toBe('text')
    expect(peekFormatFromArgv(['projects', 'list', '--format=text'])).toBe('text')
    expect(peekFormatFromArgv(['projects', 'list', '--format', 'text', '--format', 'json'])).toBe('json')
    expect(peekFormatFromArgv(['projects', 'list', '--format=json', '--format=text'])).toBe('text')
    expect(peekFormatFromArgv(['projects', 'list', '--format', 'xml'])).toBeUndefined()
    expect(peekFormatFromArgv(['files', 'search', 'p', '--', '--format', 'text'])).toBeUndefined()
    expect(peekFormatFromArgv(['files', 'search', 'p', '--format', 'text', '--', '--format', 'json'])).toBe('text')
  })

  test('--format wins over OVERLEAF_CLI_FORMAT in both directions', async () => {
    const textOverJson = await runCli(['projects', 'list', '--format', 'text'], {
      env: { OVERLEAF_CLI_FORMAT: 'json' },
    })
    expect(textOverJson.exitCode).toBe(0)
    expect(textOverJson.stderr).toBe('')
    expect(textOverJson.stdout).toContain('NAME')
    expect(() => JSON.parse(textOverJson.stdout) as unknown).toThrow()

    const jsonOverText = await runCli(['projects', 'list', '--format', 'json'], {
      env: { OVERLEAF_CLI_FORMAT: 'text' },
    })
    expect(jsonOverText.exitCode).toBe(0)
    expect(jsonOverText.stderr).toBe('')
    expect(JSON.parse(jsonOverText.stdout)).toEqual(OUTPUTS.list_projects)

    const jsonOverInvalidEnv = await runCli(['projects', 'list', '--format=json'], {
      env: { OVERLEAF_CLI_FORMAT: 'xml' },
    })
    expect(jsonOverInvalidEnv.exitCode).toBe(0)
    expect(JSON.parse(jsonOverInvalidEnv.stdout)).toEqual(OUTPUTS.list_projects)

    const envText = await runCli(['projects', 'list'], { env: { OVERLEAF_CLI_FORMAT: 'text' } })
    expect(envText.exitCode).toBe(0)
    expect(envText.stdout).toContain('Paper')
    expect(() => JSON.parse(envText.stdout) as unknown).toThrow()
  })

  test('defaults to JSON when neither flag nor env var is set', async () => {
    const run = await runCli(['projects', 'list'], { env: {} })
    expect(run.exitCode).toBe(0)
    expect(run.stderr).toBe('')
    expect(JSON.parse(run.stdout)).toEqual(OUTPUTS.list_projects)
  })

  test('--format xml and invalid OVERLEAF_CLI_FORMAT exit 2 before any session is opened', async () => {
    const badFlag = await runCli(['files', 'read', 'p', 'main.tex', '--format', 'xml'])
    expect(badFlag.exitCode).toBe(2)
    expect(badFlag.stdout).toBe('')
    expect(badFlag.createRuntime).not.toHaveBeenCalled()
    expect(JSON.parse(badFlag.stderr)).toMatchObject({ code: 'INVALID_ARGUMENT' })
    expect(badFlag.stderr).not.toContain('xml')

    const badEnv = await runCli(['files', 'read', 'p', 'main.tex'], {
      env: { OVERLEAF_CLI_FORMAT: 'xml' },
    })
    expect(badEnv.exitCode).toBe(2)
    expect(badEnv.stdout).toBe('')
    expect(badEnv.createRuntime).not.toHaveBeenCalled()
    expect(JSON.parse(badEnv.stderr)).toMatchObject({ code: 'INVALID_ARGUMENT' })
    expect(badEnv.stderr).not.toContain('xml')
  })

  test('parse errors honor explicit valid --format or OVERLEAF_CLI_FORMAT', async () => {
    const textParseError = await runCli(['files', 'read', 'p', '--format', 'text'])
    expect(textParseError.exitCode).toBe(2)
    expect(textParseError.stdout).toBe('')
    expect(textParseError.stderr.startsWith('error: ')).toBe(true)
    expect(textParseError.stderr).toContain('(INVALID_ARGUMENT, exit 2)')
    expect(textParseError.stderr).toContain('\nhint: ')

    const jsonOverrideParseError = await runCli(['files', 'read', 'p', '--format', 'json'], {
      env: { OVERLEAF_CLI_FORMAT: 'text' },
    })
    expect(jsonOverrideParseError.exitCode).toBe(2)
    expect(jsonOverrideParseError.stdout).toBe('')
    expect(JSON.parse(jsonOverrideParseError.stderr)).toMatchObject({ code: 'INVALID_ARGUMENT' })

    const envTextBadFlag = await runCli(['files', 'read', 'p', 'main.tex', '--format', 'xml'], {
      env: { OVERLEAF_CLI_FORMAT: 'text' },
    })
    expect(envTextBadFlag.exitCode).toBe(2)
    expect(envTextBadFlag.stdout).toBe('')
    expect(envTextBadFlag.stderr.startsWith('error: ')).toBe(true)
    expect(envTextBadFlag.stderr).not.toContain('xml')
  })

  test('legacy commands and --help ignore OVERLEAF_CLI_FORMAT even when set to text or invalid', async () => {
    for (const value of ['text', 'xml']) {
      for (const argv of [[], ['serve'], ['login'], ['keepalive'], ['--help'], ['unknown']]) {
        const run = await runCli(argv, { env: { OVERLEAF_CLI_FORMAT: value } })
        expect(run.exitCode, `${value} ${argv.join(' ')}`).toBe('legacy')
        expect(run.stdout).toBe('')
        expect(run.stderr).toBe('')
        expect(run.createRuntime).not.toHaveBeenCalled()
      }
      const opHelp = await runCli(['files', 'read', '--format', 'xml', '--help'], {
        env: { OVERLEAF_CLI_FORMAT: value },
      })
      expect(opHelp.exitCode).toBe(0)
      expect(opHelp.stderr).toBe('')
      expect(opHelp.stdout).toContain('Overleaf Web MCP')
    }
  })
})

describe('text error formatting and hint table', () => {
  test('replaces control characters in the message, details, and progress lines', () => {
    const error = new McpError('INVALID_ARGUMENT', 'bad\u001b[2J name', {
      details: { overleafError: 'x\u001b]0;t\u0007y', filePath: 'a\u009bb.tex' },
    })
    const formatted = formatErrorText(error, 2)
    // eslint-disable-next-line no-control-regex -- asserting control characters are gone
    expect(formatted).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u)
    expect(formatted).toContain('error: bad�[2J name (INVALID_ARGUMENT, exit 2)')
    expect(formatted).toContain('  filePath: a�b.tex')
    expect(formatProgressText(1, 2, 'step\u001b[31m')).toBe('[1/2] step�[31m\n')
  })

  test('matches the documented error block layout with details and hint', () => {
    const error = new McpError('NOT_FOUND', 'Overleaf could not find this project.', {
      details: { reason: 'project_not_found' },
    })
    expect(formatErrorText(error, 1)).toBe(
      [
        'error: Overleaf could not find this project. (NOT_FOUND, exit 1)',
        '  reason: project_not_found',
        'hint: check the project id with `overleaf-web-mcp projects list`.',
        '',
      ].join('\n')
    )
  })

  test('formats all detail value types cleanly and never prints [object Object]', () => {
    const error = new McpError('INVALID_ARGUMENT', 'Bad input.', {
      details: {
        unknownKeys: ['writeMod', 'files.0.localpth'],
        issues: [{ path: 'limit', message: 'Too big' }],
        empty: [],
        flag: true,
        count: 3,
        nothing: null,
        nested: { a: 1 },
        omitted: undefined,
      },
    })
    const formatted = formatErrorText(error, 2)
    expect(formatted).not.toContain('[object Object]')
    expect(formatted).toContain('  unknownKeys: writeMod, files.0.localpth\n')
    expect(formatted).toContain('  issues: [{"path":"limit","message":"Too big"}]\n')
    expect(formatted).toContain('  empty: []\n')
    expect(formatted).toContain('  flag: true\n')
    expect(formatted).toContain('  count: 3\n')
    expect(formatted).toContain('  nothing: null\n')
    expect(formatted).toContain('  nested: {"a":1}\n')
    expect(formatted).not.toContain('omitted')
  })

  test('formatErrorText never throws or prints [object Object] or literal undefined on exotic details', () => {
    const circularObj: Record<string, unknown> = { a: 1 }
    circularObj.self = circularObj
    const circularArr: unknown[] = []
    circularArr.push(circularArr)
    const sparse: unknown[] = []
    sparse[1] = 'a'
    const throwingToJson = {
      toJSON() {
        throw new Error('boom')
      },
    }
    const emptyToJson = {
      toJSON() {
        return undefined
      },
    }
    const error = new McpError('REMOTE_ERROR', 'Exotic details.', {
      details: {
        circularObj,
        circularArr,
        big: 42n,
        bigs: [1n, 2n],
        nestedBig: { n: 42n },
        throwingToJson,
        emptyToJson,
        sym: Symbol('s'),
        fn: () => {},
        sparse,
        omitted: undefined,
      },
    })

    const formatted = formatErrorText(error, 1)
    expect(formatted).not.toContain('[object Object]')
    expect(formatted).not.toContain('undefined')
    expect(formatted).toContain('  circularObj: [unserializable]\n')
    expect(formatted).toContain('  circularArr: [unserializable]\n')
    expect(formatted).toContain('  big: 42\n')
    expect(formatted).toContain('  bigs: 1, 2\n')
    expect(formatted).toContain('  nestedBig: [unserializable]\n')
    expect(formatted).toContain('  throwingToJson: [unserializable]\n')
    expect(formatted).toContain('  emptyToJson: [unserializable]\n')
    expect(formatted).toContain('  sym: Symbol(s)\n')
    expect(formatted).toContain('  fn: [Function]\n')
    expect(formatted).toContain('  sparse: [null,"a"]\n')
    expect(formatted).not.toContain('omitted')
  })

  test('every error code in ERROR_CODES has a non-empty hint, and no hint names a confirm parameter', () => {
    expect(Object.keys(DEFAULT_ERROR_HINTS).sort()).toEqual([...ERROR_CODES].sort())
    for (const code of ERROR_CODES) {
      const hint = DEFAULT_ERROR_HINTS[code]
      expect(hint.trim().length, code).toBeGreaterThan(0)
      expect(hint, code).not.toMatch(FORBIDDEN_HINT)
      const resolved = hintForError(new McpError(code, 'x'), 1)
      expect(resolved.trim().length, code).toBeGreaterThan(0)
      expect(resolved, code).not.toMatch(FORBIDDEN_HINT)
    }
  })

  test('exit 5 and unknown outcome always warn not to re-run and to check the project first', () => {
    const cases: Array<[McpError, number]> = [
      [new McpError('OUTCOME_UNKNOWN', 'Unknown.'), 5],
      [new McpError('TIMEOUT', 'Timed out.', { retryable: true }), 5],
      [new McpError('TRANSIENT_FAILURE', 'Transient.'), 5],
      [new McpError('REVISION_CONFLICT', 'Conflict.', { details: { outcome: 'unknown' } }), 5],
      [new McpError('REMOTE_ERROR', 'Remote.', { details: { outcome: 'unknown' } }), 1],
    ]
    for (const [error, exitCode] of cases) {
      const hint = hintForError(error, exitCode)
      expect(hint, `${error.code}/${exitCode}`).toMatch(/do not re-run/iu)
      expect(hint, `${error.code}/${exitCode}`).toMatch(/check|project|document/iu)
      expect(hint, `${error.code}/${exitCode}`).not.toMatch(FORBIDDEN_HINT)
    }
  })

  test('partly applied writes warn to inspect first and never re-run the whole call', () => {
    const created = hintForError(new McpError('INVALID_ARGUMENT', 'x', { details: { created: true } }), 4)
    expect(created).toContain('already created')
    expect(created).not.toMatch(FORBIDDEN_HINT)

    const createdAuth = hintForError(new McpError('AUTH_EXPIRED', 'x', { details: { created: true } }), 3)
    expect(createdAuth).toContain('overleaf-web-mcp login')
    expect(createdAuth).toContain('do not re-run')
    expect(createdAuth).not.toMatch(FORBIDDEN_HINT)

    const applied = hintForError(new McpError('RATE_LIMITED', 'x', { details: { applied: ['compiler'] } }), 4)
    expect(applied).toContain('already stored')
    expect(applied).not.toMatch(FORBIDDEN_HINT)
  })

  test('all kind, reason, and outcome specializations produce safe, tailored hints', () => {
    const variants: Array<[ErrorCode, Record<string, unknown>, number, RegExp]> = [
      ['AUTH_EXPIRED', { reason: 'sign_in_in_progress' }, 3, /browser window/iu],
      ['PERMISSION_DENIED', { reason: 'not_authorized' }, 3, /auth_status/iu],
      ['PERMISSION_DENIED', { reason: 'unauthorized' }, 3, /auth_status/iu],
      ['PERMISSION_DENIED', { accessLevel: 'review', required: 'edit' }, 3, /writeMode: "tracked".*sync apply/u],
      ['PERMISSION_DENIED', { accessLevel: 'readOnly', required: 'review' }, 3, /read-only/iu],
      ['PERMISSION_DENIED', { accessLevel: 'readOnly', required: 'edit' }, 3, /read-only/iu],
      ['NOT_FOUND', { reason: 'project_not_found' }, 1, /projects list/iu],
      ['NOT_FOUND', { reason: 'no_display' }, 1, /desktop display/iu],
      ['NOT_FOUND', { missingChangeIds: ['c1'] }, 1, /tracked-changes list/iu],
      ['NOT_FOUND', { errno: 'ENOENT' }, 1, /local file/iu],
      ['PROTOCOL_UNSUPPORTED', { kind: 'applied_untracked' }, 4, /untracked/iu],
      ['PROTOCOL_UNSUPPORTED', { actual: 3 }, 1, /OVERLEAF_PROTOCOL_VERSIONS/u],
      ['PROTOCOL_UNSUPPORTED', { kind: 'response_shape' }, 1, /doctor/iu],
      ['DOC_TOO_LARGE', { kind: 'flattened' }, 1, /include tree/iu],
      ['DOC_TOO_LARGE', { kind: 'includes' }, 1, /include tree/iu],
      ['TIMEOUT', { outcome: 'not_applied' }, 4, /nothing was applied/iu],
      ['COMPILE_FAILED', { buildRef: 'b1' }, 1, /compile log/iu],
      ['COMPILE_TIMEOUT', { buildRef: 'b1' }, 1, /compile log/iu],
      ['INVALID_ARGUMENT', { kind: 'edit_not_found' }, 2, /oldText/u],
      ['INVALID_ARGUMENT', { kind: 'edit_ambiguous' }, 2, /once/iu],
      ['INVALID_ARGUMENT', { kind: 'spans_files' }, 2, /files write/iu],
      ['INVALID_ARGUMENT', { kind: 'binary_file' }, 2, /binary/iu],
      ['INVALID_ARGUMENT', { kind: 'version_ahead' }, 2, /currentVersion/u],
      ['INVALID_ARGUMENT', { kind: 'no_history' }, 2, /history/iu],
      ['INVALID_ARGUMENT', { kind: 'tag_name_taken' }, 2, /tag name/iu],
      ['INVALID_ARGUMENT', { kind: 'cross_origin' }, 2, /OVERLEAF_BASE_URL/u],
      ['INVALID_ARGUMENT', { overlappingChangeIds: ['c1'] }, 2, /overlapping/iu],
      ['INVALID_ARGUMENT', { duplicateChangeIds: ['c1'] }, 2, /once/iu],
      ['INVALID_ARGUMENT', { line: 4 }, 2, /Basic Multilingual Plane/u],
      ['INVALID_ARGUMENT', { unknownKeys: ['foo'] }, 2, /schema/iu],
      ['INVALID_ARGUMENT', { issues: [{ path: 'a', message: 'b' }] }, 2, /schema/iu],
      ['INVALID_ARGUMENT', { errno: 'EACCES' }, 2, /local file/iu],
      ['INVALID_ARGUMENT', { missing: 'document_replace' }, 2, /files write/iu],
      ['CONFIRMATION_MISMATCH', { missing: 'confirmPath' }, 2, /verification value/iu],
      ['RATE_LIMITED', { reason: 'join_rate_limited' }, 7, /project joins/iu],
      ['REMOTE_DRIFT', { changed: 'local' }, 4, /local folder/iu],
      ['REMOTE_DRIFT', { changed: 'remote' }, 4, /Overleaf project/iu],
      ['REMOTE_DRIFT', { changed: 'both' }, 4, /sync plan/iu],
      ['PATH_OUTSIDE_ROOT', { kind: 'session_files' }, 2, /saved session/iu],
      ['PATH_OUTSIDE_ROOT', { kind: 'outside_folder' }, 2, /symbolic link/iu],
      ['PATH_OUTSIDE_ROOT', { kind: 'outside_read_roots' }, 2, /OVERLEAF_LOCAL_READ_ROOTS/u],
      ['PATH_OUTSIDE_ROOT', { kind: 'outside_write_roots' }, 2, /OVERLEAF_LOCAL_WRITE_ROOTS/u],
      ['POLICY_DENIED', { effect: 'overleaf-write' }, 3, /OVERLEAF_ALLOWED_EFFECTS/u],
      ['REVIEW_UNSUPPORTED', { kind: 'feature_disabled' }, 3, /web editor/iu],
      ['REVIEW_UNSUPPORTED', { kind: 'route_unavailable' }, 3, /web editor/iu],
      ['REVIEW_UNSUPPORTED', { kind: 'document_protocol' }, 3, /web editor/iu],
      ['REMOTE_ERROR', { outcome: 'not_applied' }, 4, /nothing was applied/iu],
      ['REMOTE_ERROR', { kind: 'network' }, 1, /may have reached Overleaf, so inspect the project/u],
      ['REMOTE_ERROR', { kind: 'network' }, 5, /do not re-run/iu],
      ['REMOTE_ERROR', { kind: 'network' }, 7, /proxy settings, then try again\.$/u],
      ['REMOTE_ERROR', { kind: 'cross_origin' }, 1, /OVERLEAF_BASE_URL/u],
    ]
    for (const [code, details, exitCode, expected] of variants) {
      const hint = hintForError(new McpError(code, 'x', { details }), exitCode)
      expect(hint, `${code} ${JSON.stringify(details)}`).toMatch(expected)
      expect(hint, `${code} ${JSON.stringify(details)}`).not.toMatch(FORBIDDEN_HINT)
    }
  })

  test('policy, network, and review-only hints follow the error table', () => {
    expect(hintForError(new McpError('POLICY_DENIED', 'x', { details: { effect: 'overleaf-write' } }), 3)).toBe(
      'this effect is blocked by OVERLEAF_ALLOWED_EFFECTS; see `overleaf-web-mcp capabilities`, and ask whoever configured the policy rather than working around it.'
    )
    expect(hintForError(new McpError('REMOTE_ERROR', 'x', { details: { kind: 'network' } }), 7)).toBe(
      'check network connectivity and proxy settings, then try again.'
    )
    expect(hintForError(new McpError('REMOTE_ERROR', 'x', { details: { kind: 'network' } }), 1)).toBe(
      'check network connectivity and proxy settings; the request may have reached Overleaf, so inspect the project before running it again.'
    )
    expect(
      hintForError(new McpError('PERMISSION_DENIED', 'x', { details: { accessLevel: 'review', required: 'edit' } }), 3)
    ).toBe(
      'check your project access level; a review-only collaborator can write text only as tracked changes (`writeMode: "tracked"` in the request, or `--tracked` on `files write` and `sync apply`).'
    )

    // No policy or local-root hint tells the caller to change the policy.
    const policyCases: Array<[ErrorCode, Record<string, unknown> | undefined]> = [
      ['POLICY_DENIED', undefined],
      ['POLICY_DENIED', { effect: 'overleaf-write' }],
      ['POLICY_DENIED', { parameter: 'projectId' }],
      ['PATH_OUTSIDE_ROOT', undefined],
      ['PATH_OUTSIDE_ROOT', { kind: 'session_files' }],
      ['PATH_OUTSIDE_ROOT', { kind: 'outside_folder' }],
      ['PATH_OUTSIDE_ROOT', { kind: 'outside_read_roots' }],
      ['PATH_OUTSIDE_ROOT', { kind: 'outside_write_roots' }],
    ]
    for (const [code, details] of policyCases) {
      for (const exitCode of [2, 3]) {
        const hint = hintForError(new McpError(code, 'x', details === undefined ? {} : { details }), exitCode)
        expect(hint, `${code} ${JSON.stringify(details)}`).not.toMatch(/update the policy/iu)
        expect(hint, `${code} ${JSON.stringify(details)}`).not.toMatch(FORBIDDEN_HINT)
      }
    }
  })

  test('real assertUpdatePermitted PERMISSION_DENIED errors get accurate, safe hints', () => {
    const capture = (level: string, update: Record<string, unknown>): McpError => {
      try {
        assertUpdatePermitted(level, update)
      } catch (error) {
        return error as McpError
      }
      throw new Error('Expected assertUpdatePermitted to throw')
    }

    const reviewUntracked = capture('review', { op: [{ i: 'hello', p: 0 }] })
    expect(reviewUntracked.details).toEqual({ accessLevel: 'review', required: 'edit' })
    const reviewHint = hintForError(reviewUntracked, 3)
    expect(reviewHint).toContain('--tracked')
    expect(reviewHint).not.toMatch(FORBIDDEN_HINT)

    const readOnlyTracked = capture('readOnly', { op: [{ i: 'hello', p: 0 }], meta: { tc: true } })
    expect(readOnlyTracked.details).toEqual({ accessLevel: 'readOnly', required: 'review' })
    const readOnlyTrackedHint = hintForError(readOnlyTracked, 3)
    expect(readOnlyTrackedHint).toMatch(/read-only/iu)
    expect(readOnlyTrackedHint).not.toContain('--tracked')
    expect(readOnlyTrackedHint).not.toMatch(FORBIDDEN_HINT)

    const readOnlyUntracked = capture('readOnly', { op: [{ i: 'hello', p: 0 }] })
    expect(readOnlyUntracked.details).toEqual({ accessLevel: 'readOnly', required: 'edit' })
    const readOnlyUntrackedHint = hintForError(readOnlyUntracked, 3)
    expect(readOnlyUntrackedHint).toMatch(/read-only/iu)
    expect(readOnlyUntrackedHint).not.toContain('--tracked')
    expect(readOnlyUntrackedHint).not.toMatch(FORBIDDEN_HINT)

    // Review collaborator blocked from deciding tracked changes (no `required`) does not get `--tracked`.
    const decideReviewHint = hintForError(
      new McpError('PERMISSION_DENIED', 'Cannot decide.', { details: { accessLevel: 'review' } }),
      3
    )
    expect(decideReviewHint).not.toContain('--tracked')
    expect(decideReviewHint).not.toMatch(FORBIDDEN_HINT)
  })
})

describe('text renderers for reads, diagnostics, writes, and JSON fallback', () => {
  test('projects list renders aligned table, handles missing lastUpdated and empty list', () => {
    const single = formatOperationResultText('list_projects', OUTPUTS.list_projects)
    expect(single).toBe('NAME   ID  STATUS  LAST UPDATED\nPaper  p   -       -\n')

    const multi = formatOperationResultText('list_projects', {
      projects: [
        {
          id: '0123456789abcdef01234567',
          name: 'Thesis\nDraft',
          accessLevel: 'owner',
          lastUpdated: '2026-11-20T12:00:00.000Z',
          archived: false,
          trashed: false,
        },
        { id: 'short', name: 'Notes', accessLevel: 'readAndWrite', archived: false, trashed: false },
      ],
      totalMatched: 2,
      totalProjects: 2,
    })
    expect(multi).toBe(
      [
        'NAME          ID                        STATUS  LAST UPDATED',
        'Thesis Draft  0123456789abcdef01234567  -       2026-11-20T12:00:00.000Z',
        'Notes         short                     -       -',
        '',
      ].join('\n')
    )

    expect(formatOperationResultText('list_projects', { projects: [], totalMatched: 0, totalProjects: 0 })).toBe(
      'No projects.\n'
    )
  })

  test('projects list shows archived and trashed status, tags when any, and how many --limit left out', () => {
    const base = { accessLevel: 'owner', archived: false, trashed: false }
    expect(
      formatOperationResultText('list_projects', {
        projects: [
          { ...base, id: 'p1', name: 'Live' },
          { ...base, id: 'p2', name: 'Old', archived: true },
          { ...base, id: 'p3', name: 'Gone', trashed: true },
          { ...base, id: 'p4', name: 'Both', archived: true, trashed: true },
        ],
        totalMatched: 4,
        totalProjects: 4,
      })
    ).toBe(
      [
        'NAME  ID  STATUS             LAST UPDATED',
        'Live  p1  -                  -',
        'Old   p2  archived           -',
        'Gone  p3  trashed            -',
        'Both  p4  archived, trashed  -',
        '',
      ].join('\n')
    )

    expect(
      formatOperationResultText('list_projects', {
        projects: [
          {
            ...base,
            id: 'p1',
            name: 'Thesis',
            lastUpdated: '2026-11-20T12:00:00.000Z',
            tags: [
              { id: 't1', name: 'PhD' },
              { id: 't2', name: 'Drafts' },
            ],
          },
          { ...base, id: 'p2', name: 'Notes', tags: [] },
        ],
        totalMatched: 120,
        totalProjects: 130,
        tags: [],
      })
    ).toBe(
      [
        'NAME    ID  STATUS  LAST UPDATED              TAGS',
        'Thesis  p1  -       2026-11-20T12:00:00.000Z  PhD, Drafts',
        'Notes   p2  -       -                         -',
        'showing 2 of 120; pass --limit',
        '',
      ].join('\n')
    )

    // Tags present but all empty: no TAGS column.
    expect(
      formatOperationResultText('list_projects', {
        projects: [{ ...base, id: 'p1', name: 'A', tags: [] }],
        totalMatched: 1,
        totalProjects: 1,
      })
    ).toBe('NAME  ID  STATUS  LAST UPDATED\nA     p1  -       -\n')
  })

  test('control characters in remote strings are shown as U+FFFD, never written to the terminal', () => {
    const checks: Array<[string, string | undefined]> = [
      [
        'projects',
        formatOperationResultText('list_projects', {
          projects: [
            {
              id: `p${ESCAPES}`,
              name: `Paper${ESCAPES}`,
              accessLevel: 'owner',
              lastUpdated: `2026${ESCAPES}`,
              archived: false,
              trashed: false,
              tags: [{ id: 't', name: `Tag${ESCAPES}` }],
            },
          ],
          totalMatched: 1,
          totalProjects: 1,
        }),
      ],
      [
        'tree',
        formatOperationResultText('get_project_tree', {
          entities: [
            { id: 'f', name: `dir${ESCAPES}`, path: `dir${ESCAPES}`, type: 'folder', parentFolderId: 'root' },
            {
              id: 'd',
              name: `main${ESCAPES}.tex`,
              path: `dir${ESCAPES}/main${ESCAPES}.tex`,
              type: 'doc',
              parentFolderId: 'f',
            },
          ],
          trackChangesActive: false,
          hashNote: 'note',
        }),
      ],
      [
        'search',
        formatOperationResultText('search_project', {
          matches: [{ filePath: `a${ESCAPES}.tex`, line: 1, column: 1, preview: `see ${ESCAPES} here\tand` }],
          totalMatches: 1,
          truncated: false,
          filesSearched: 1,
          binaryFilesSkipped: 0,
        }),
      ],
      [
        'comments',
        formatOperationResultText('list_comments', {
          threads: [
            {
              id: `t${ESCAPES}`,
              status: 'open',
              filePath: `main${ESCAPES}.tex`,
              start: { line: 1, column: 1 },
              messages: [{ author: { id: 'u', displayName: `Mallory${ESCAPES}` }, content: `Body${ESCAPES}\nmore` }],
            },
            { id: `t2${ESCAPES}`, status: 'resolved', messages: [] },
          ],
          positionsUnavailable: false,
        }),
      ],
      [
        'compile errorLines',
        formatOperationResultText('get_compile_log', {
          buildId: 'b',
          file: 'output.log',
          log: '',
          truncated: false,
          errorLines: [{ line: 3, text: `! Error${ESCAPES}` }],
        }),
      ],
      [
        'add_comment',
        formatOperationResultText(
          'add_comment',
          { ...OUTPUTS.add_comment, threadId: `t${ESCAPES}` },
          {
            filePath: `main${ESCAPES}.tex`,
          }
        ),
      ],
      [
        'set_comment_status',
        formatOperationResultText('set_comment_status', { ...OUTPUTS.set_comment_status, threadId: `t${ESCAPES}` }),
      ],
    ]
    for (const [label, text] of checks) {
      expect(text, label).toBeDefined()
      expect(CONTROL_BYTES.test(text!), label).toBe(false)
      expect(text, label).toContain('\uFFFD')
    }
    // The author name and comment body keep their printable text around the replacement.
    const comments = checks.find(([label]) => label === 'comments')![1]!
    expect(comments).toContain(
      '(Mallory\uFFFD]8;;https://evil.test\uFFFDx\uFFFD]8;;\uFFFD\uFFFD[2J\uFFFD \uFFFD31m): Body'
    )
    // Tabs and newlines in one-line fields are folded to spaces, as before.
    expect(checks.find(([label]) => label === 'search')![1]).toMatch(/ here and\n$/u)

    // `files read` and the raw compile log stay verbatim, as cat would print them.
    expect(formatOperationResultText('read_file', { ...OUTPUTS.read_file, content: `x${ESCAPES}` })).toBe(`x${ESCAPES}`)
    expect(
      formatOperationResultText('get_compile_log', {
        buildId: 'b',
        file: 'output.log',
        log: `log\u001b[31m red`,
        truncated: false,
        errorLines: [],
      })
    ).toBe('log\u001b[31m red\n')
  })

  test('tree renders an indented hierarchy with folders, root marker, implicit parents, and empty state', () => {
    expect(formatOperationResultText('get_project_tree', OUTPUTS.get_project_tree)).toBe('fig.png\nmain.tex (root)\n')

    const nested = formatOperationResultText('get_project_tree', {
      entities: [
        { id: 'd1', name: 'main.tex', path: 'main.tex', type: 'doc', parentFolderId: 'root' },
        { id: 'f1', name: 'chapters', path: 'chapters', type: 'folder', parentFolderId: 'root' },
        { id: 'd2', name: 'intro.tex', path: 'chapters/intro.tex', type: 'doc', parentFolderId: 'f1' },
        { id: 'f2', name: 'plot.pdf', path: 'chapters/figures/plot.pdf', type: 'file', parentFolderId: 'f3' },
        { id: 'f4', name: 'empty', path: 'empty', type: 'folder', parentFolderId: 'root' },
      ],
      rootDocPath: 'main.tex',
      trackChangesActive: false,
      hashNote: 'note',
    })
    expect(nested).toBe(
      ['chapters/', '  figures/', '    plot.pdf', '  intro.tex', 'empty/', 'main.tex (root)', ''].join('\n')
    )

    expect(
      formatOperationResultText('get_project_tree', { entities: [], trackChangesActive: false, hashNote: 'note' })
    ).toBe('(empty project)\n')
  })

  test('files read prints raw content verbatim without adding or stripping newlines, including empty content', async () => {
    expect(formatOperationResultText('read_file', OUTPUTS.read_file)).toBe('Hello')
    expect(formatOperationResultText('read_file', { ...OUTPUTS.read_file, content: 'line 1\n"line 2"\n' })).toBe(
      'line 1\n"line 2"\n'
    )

    const fake = fakeServiceRuntime()
    fake.documents.readFile.mockResolvedValue({ ...OUTPUTS.read_file, content: '' })
    const emptyRun = await runCli(['files', 'read', 'p', 'empty.tex', '--format', 'text'], { runtime: fake })
    expect(emptyRun.exitCode).toBe(0)
    expect(emptyRun.stderr).toBe('')
    expect(emptyRun.stdout).toBe('')
  })

  test('files search renders path:line: text lines, truncation notice, and empty state', () => {
    expect(formatOperationResultText('search_project', OUTPUTS.search_project)).toBe(
      'chapters/intro.tex:3: See \\cite{key}.\n'
    )
    expect(
      formatOperationResultText('search_project', {
        matches: [{ filePath: 'a.tex', line: 10, column: 1, preview: 'foo\nbar' }],
        totalMatches: 5,
        truncated: true,
        filesSearched: 2,
        binaryFilesSkipped: 0,
      })
    ).toBe('a.tex:10: foo bar\n... truncated (showing 1 of 5 matches)\n')
    expect(
      formatOperationResultText('search_project', {
        matches: [{ filePath: 'a.tex', line: 5, column: 1, preview: 'safe\rOVERWRITE' }],
        totalMatches: 1,
        truncated: false,
        filesSearched: 1,
        binaryFilesSkipped: 0,
      })
    ).toBe('a.tex:5: safe OVERWRITE\n')
    expect(
      formatOperationResultText('search_project', {
        matches: [],
        totalMatches: 0,
        truncated: false,
        filesSearched: 1,
        binaryFilesSkipped: 0,
      })
    ).toBe('No matches.\n')
    expect(
      formatOperationResultText('search_project', {
        matches: [],
        totalMatches: 0,
        truncated: true,
        filesSearched: 100,
        binaryFilesSkipped: 0,
      })
    ).toBe('No matches (search truncated; not all files were searched).\n')
    // Truncated by the document cap: every match found is shown, but some files were never read.
    expect(
      formatOperationResultText('search_project', {
        matches: [{ filePath: 'a.tex', line: 2, column: 1, preview: 'hit' }],
        totalMatches: 1,
        truncated: true,
        filesSearched: 100,
        binaryFilesSkipped: 0,
      })
    ).toBe('a.tex:2: hit\n... truncated (not all files were searched)\n')
  })

  test('comments list renders one entry per line for located, unlocated, null-author, multi-reply, and empty', () => {
    expect(formatOperationResultText('list_comments', OUTPUTS.list_comments)).toBe('[open] t (Ada): Why?\n')
    expect(
      formatOperationResultText('list_comments', {
        threads: [
          {
            id: 't1',
            status: 'open',
            filePath: 'main.tex',
            start: { line: 12, column: 1 },
            messages: [
              { author: { id: 'u1', displayName: 'Ada' }, content: 'First\nline' },
              { author: { id: 'u2', displayName: 'Grace' }, content: 'Reply' },
              { author: null, content: 'Second reply' },
            ],
          },
          {
            id: 't2',
            status: 'resolved',
            unlocated: true,
            messages: [{ author: null, content: 'Done.' }],
          },
          { id: 't3', status: 'open', messages: [] },
        ],
        positionsUnavailable: false,
      })
    ).toBe(
      [
        '[open] main.tex:12 t1 (Ada): First line (+2 replies)',
        '[resolved] unlocated t2 (unknown): Done.',
        '[open] t3 (no messages)',
        '',
      ].join('\n')
    )
    expect(formatOperationResultText('list_comments', { threads: [], positionsUnavailable: false })).toBe(
      'No comments.\n'
    )
  })

  test('compile log renders one line per entry, falls back to errorLines, and stays separate from --errors-only', async () => {
    expect(formatOperationResultText('get_compile_log', OUTPUTS.get_compile_log)).toBe('This is pdfTeX\n')
    expect(
      formatOperationResultText('get_compile_log', {
        buildId: 'b',
        file: 'output.log',
        log: 'line 1\nline 2\n',
        truncated: false,
        errorLines: [],
      })
    ).toBe('line 1\nline 2\n')
    expect(
      formatOperationResultText('get_compile_log', {
        buildId: 'b',
        file: 'output.log',
        log: '',
        truncated: false,
        errorLines: [{ line: 42, text: '! Undefined control sequence.' }],
      })
    ).toBe('42: ! Undefined control sequence.\n')
    expect(
      formatOperationResultText('get_compile_log', {
        buildId: 'b',
        file: 'output.log',
        log: '',
        truncated: false,
        errorLines: [],
      })
    ).toBe('No log output.\n')
    expect(
      formatOperationResultText('get_compile_log', {
        buildId: 'b',
        file: 'output.log',
        log: '   \n  \t \n',
        truncated: false,
        errorLines: [{ line: 12, text: '! Undefined control sequence.' }],
      })
    ).toBe('12: ! Undefined control sequence.\n')
    expect(
      formatOperationResultText('get_compile_log', {
        buildId: 'b',
        file: 'output.log',
        log: '   \n  ',
        truncated: false,
        errorLines: [],
      })
    ).toBe('No log output.\n')
    expect(
      formatOperationResultText('get_compile_log', {
        buildId: 'b',
        file: 'output.log',
        log: '',
        truncated: false,
        errorLines: [{ line: 5, text: 'err\rOVERWRITE' }],
      })
    ).toBe('5: err OVERWRITE\n')
    expect(
      formatOperationResultText('get_compile_log', {
        buildId: 'b',
        file: 'output.log',
        log: 'line 1\rline 2\n',
        truncated: false,
        errorLines: [],
      })
    ).toBe('line 1\nline 2\n')

    // A cut log says so on its last line, after the log and after the errorLines fallback.
    expect(
      formatOperationResultText('get_compile_log', {
        buildId: 'b',
        file: 'output.log',
        log: 'line 199\nline 200\n',
        truncated: true,
        errorLines: [],
      })
    ).toBe('line 199\nline 200\n... truncated\n')
    expect(
      formatOperationResultText('get_compile_log', {
        buildId: 'b',
        file: 'output.log',
        log: '',
        truncated: true,
        errorLines: [{ line: 7, text: '! Missing $ inserted.' }],
      })
    ).toBe('7: ! Missing $ inserted.\n... truncated\n')
    // --errors-only on a clean build: no errors, not a missing log.
    const clean = { buildId: 'b', file: 'output.log', log: '', truncated: false, errorLines: [] }
    expect(formatOperationResultText('get_compile_log', clean, { projectId: 'p', format: 'errors-only' })).toBe(
      'No errors.\n'
    )
    expect(formatOperationResultText('get_compile_log', clean, { projectId: 'p', format: 'raw' })).toBe(
      'No log output.\n'
    )

    const fake = fakeServiceRuntime()
    const run = await runCli(['compile', 'log', 'p', '--build-ref', 'ref', '--errors-only', '--format', 'text'], {
      runtime: fake,
    })
    expect(run.exitCode).toBe(0)
    expect(run.stdout).toBe('This is pdfTeX\n')
    expect(fake.compile.getCompileLog).toHaveBeenCalledWith('p', expect.objectContaining({ format: 'errors-only' }))

    fake.compile.getCompileLog.mockResolvedValue(clean)
    const cleanRun = await runCli(['compile', 'log', 'p', '--build-ref', 'ref', '--errors-only', '--format', 'text'], {
      runtime: fake,
    })
    expect(cleanRun.exitCode).toBe(0)
    expect(cleanRun.stdout).toBe('No errors.\n')
  })

  test('doctor prints one check per line on stdout with empty stderr on both exit 0 and exit 1, with no PII', async () => {
    const report: DoctorReport = {
      version: '1.4.1',
      checks: [
        { id: 'config', status: 'ok' },
        { id: 'session.cookieJar', status: 'failed', code: 'AUTH_EXPIRED' },
        { id: 'bootstrap.page', status: 'skipped' },
      ],
    }
    const formatted = formatDoctorText(report)
    const lines = formatted.trimEnd().split('\n')
    expect(lines).toHaveLength(3)
    expect(lines[0]).toBe('ok          config')
    expect(lines[1]).toBe('failed      session.cookieJar (AUTH_EXPIRED)')
    expect(lines[2]).toBe('skipped     bootstrap.page')

    const dir = await mkdtemp(join(tmpdir(), 'overleaf-format-doctor-'))
    tempDirs.push(dir)
    const cookiePath = join(dir, 'cookies.txt')
    const failing = await runCli(['doctor', '--format', 'text'], {
      env: { OVERLEAF_COOKIE_JAR_FILE: cookiePath, OVERLEAF_BASE_URL: 'https://overleaf.test' },
    })
    expect(failing.exitCode).toBe(1)
    expect(failing.stderr).toBe('')
    const failingLines = failing.stdout.trimEnd().split('\n')
    expect(failingLines).toHaveLength(DOCTOR_CHECK_IDS.length)
    expect(failing.stdout).toContain('failed      session.cookieJar (AUTH_EXPIRED)')
    expect(failing.stdout).not.toContain(cookiePath)
    expect(() => JSON.parse(failing.stdout) as unknown).toThrow()

    // Passing doctor (exit 0) also prints one line per check on stdout with empty stderr and no PII.
    await writeFile(
      cookiePath,
      '# Netscape HTTP Cookie File\n.overleaf.test\tTRUE\t/\tTRUE\t2147483647\toverleaf.sid\tsession\n'
    )
    if (process.platform !== 'win32') await chmod(cookiePath, 0o600)
    const passing = await runCli(['doctor', '--format', 'text'], {
      env: { OVERLEAF_COOKIE_JAR_FILE: cookiePath, OVERLEAF_BASE_URL: 'https://overleaf.test' },
      doctor: {
        doctor: {
          fetcher: async input => {
            const url = new URL(String(input))
            if (url.pathname === '/project') {
              return new Response('<meta name="ol-csrfToken" content="csrf"><meta name="ol-user_id" content="u1">')
            }
            if (url.pathname === '/api/project') {
              return Response.json({
                totalSize: 1,
                projects: [{ _id: 'proj1', name: 'SecretPaper', accessLevel: 'owner' }],
              })
            }
            return new Response('', { status: 404 })
          },
        },
      },
    })
    expect(passing.exitCode).toBe(0)
    expect(passing.stderr).toBe('')
    expect(passing.stdout.trimEnd().split('\n')).toHaveLength(DOCTOR_CHECK_IDS.length)
    expect(passing.stdout).toContain('ok          api.projects\n')
    expect(passing.stdout).toContain('skipped     policy.project\n')
    expect(passing.stdout).not.toContain('SecretPaper')
    expect(passing.stdout).not.toContain(cookiePath)

    // Invalid projectId still fails before checks with text error on stderr and exit 2.
    const invalidId = await runCli(['doctor', '../bad', '--format', 'text'])
    expect(invalidId.exitCode).toBe(2)
    expect(invalidId.stdout).toBe('')
    expect(invalidId.stderr.startsWith('error: ')).toBe(true)
    expect(invalidId.stderr).toContain('(INVALID_ARGUMENT, exit 2)')
  })

  test('capabilities prints one check per line without session paths', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'overleaf-format-cap-'))
    tempDirs.push(dir)
    const cookiePath = join(dir, 'secret-cookies.txt')
    const profileDir = join(dir, 'secret-profile')
    const config = readConfig({
      OVERLEAF_COOKIE_JAR_FILE: cookiePath,
      OVERLEAF_BROWSER_PROFILE_DIR: profileDir,
      OVERLEAF_ALLOWED_EFFECTS: 'overleaf-read',
    })
    const text = formatCapabilitiesText(buildCapabilities(config))
    expect(() => JSON.parse(text) as unknown).toThrow()
    expect(text).toContain('backend: web-session\n')
    expect(text).toContain('policy.effectsRestricted: true\n')
    expect(text).toContain('project.projectId: unknown\n')
    // Each blocked operation is listed with its blocked effects, right after the count.
    const capLines = text.split('\n')
    const countAt = capLines.findIndex(line => line.startsWith('operations: '))
    expect(capLines[countAt]).toMatch(/^operations: \d+ \([1-9]\d* blocked\)$/u)
    expect(capLines[countAt + 1]).toMatch(/^ {2}blocked: [a-z_]+ \([a-z-]+(?:, [a-z-]+)*\)$/u)
    expect(text).toContain('  blocked: create_file (overleaf-write)\n')
    expect(text).toContain('  blocked: write_file (local-read, overleaf-write)\n')
    expect(text).not.toContain('  blocked: read_file')
    const blockedCount = Number(/\((\d+) blocked\)/u.exec(capLines[countAt]!)![1])
    expect(capLines.filter(line => line.startsWith('  blocked: '))).toHaveLength(blockedCount)
    expect(formatCapabilitiesText(buildCapabilities(readConfig({})))).not.toContain('blocked: ')
    expect(text).not.toContain(cookiePath)
    expect(text).not.toContain(profileDir)

    const cliRun = await runCli(['capabilities', '--format', 'text'], {
      env: { OVERLEAF_COOKIE_JAR_FILE: cookiePath, OVERLEAF_BROWSER_PROFILE_DIR: profileDir },
    })
    expect(cliRun.exitCode).toBe(0)
    expect(cliRun.stderr).toBe('')
    expect(cliRun.createRuntime).not.toHaveBeenCalled()
    expect(cliRun.stdout).toContain('backend: web-session\n')
    expect(cliRun.stdout).not.toContain(cookiePath)
    expect(cliRun.stdout).not.toContain(profileDir)

    const deniedProject = await runCli(['capabilities', 'p1', '--format', 'text'], {
      env: { OVERLEAF_ALLOWED_PROJECTS: 'p2' },
    })
    expect(deniedProject.exitCode).toBe(0)
    expect(deniedProject.createRuntime).not.toHaveBeenCalled()
    expect(deniedProject.stdout).toContain('project.projectId: p1\n')
    expect(deniedProject.stdout).toContain('project.allowedByPolicy: false\n')

    const allowedProject = await runCli(['capabilities', 'p', '--format', 'text'])
    expect(allowedProject.exitCode).toBe(0)
    expect(allowedProject.stdout).toContain('project.projectId: p\n')
    expect(allowedProject.stdout).toContain('project.allowedByPolicy: true\n')
    expect(allowedProject.stdout).toContain('project.accessLevel: owner\n')
    expect(allowedProject.stdout).toContain('backend.review.decide: true\n')
  })

  test('all 7 revision-bearing writes print one summary line with the new revision', async () => {
    const fake = fakeServiceRuntime()
    fake.documents.writeFile.mockResolvedValue({ ...OUTPUTS.write_file, writeMode: 'tracked' })
    const shorthandWrite = await runCli(
      ['files', 'write', 'p', 'main.tex', '--revision', 'r1', '--stdin', '--tracked', '--format', 'text'],
      { runtime: fake }
    )
    expect(shorthandWrite.exitCode).toBe(0)
    expect(shorthandWrite.stderr).toBe('')
    expect(shorthandWrite.stdout).toBe('Wrote main.tex (tracked, revision r2).\n')
    expect(formatOperationResultText('write_file', OUTPUTS.write_file, { filePath: 'main.tex' })).toBe(
      'Wrote main.tex (revision r2).\n'
    )
    expect(
      formatOperationResultText(
        'write_file',
        { ...OUTPUTS.write_file, writeMode: 'tracked', recoveredAfterTimeout: true },
        { filePath: 'main.tex' }
      )
    ).toBe('Wrote main.tex (tracked, recovered after timeout, revision r2).\n')
    expect(formatOperationResultText('write_file', OUTPUTS.write_file)).toBe('Wrote document (revision r2).\n')

    expect(formatOperationResultText('create_file', OUTPUTS.create_file, { filePath: 'new.tex' })).toBe(
      'Created new.tex (revision r1).\n'
    )
    expect(
      formatOperationResultText('write_section', { ...OUTPUTS.write_section, filePath: 'ch1.tex' }, { sectionId: 's1' })
    ).toBe('Updated section s1 in ch1.tex (revision r2).\n')
    expect(formatOperationResultText('write_section', OUTPUTS.write_section)).toBe('Updated section (revision r2).\n')

    expect(formatOperationResultText('add_comment', OUTPUTS.add_comment, { filePath: 'main.tex' })).toBe(
      'Added comment thread t on main.tex (revision r).\n'
    )
    expect(formatOperationResultText('set_comment_status', OUTPUTS.set_comment_status)).toBe(
      'Resolved comment thread t (revision r2).\n'
    )
    expect(formatOperationResultText('set_comment_status', { ...OUTPUTS.set_comment_status, status: 'open' })).toBe(
      'Reopened comment thread t (revision r2).\n'
    )
    expect(formatOperationResultText('manage_tracked_changes', OUTPUTS.manage_tracked_changes)).toBe(
      'Accepted 1 tracked change in main.tex (0 remaining, revision r).\n'
    )
    expect(
      formatOperationResultText('manage_tracked_changes', {
        ...OUTPUTS.manage_tracked_changes,
        action: 'reject',
        changeIds: ['c1', 'c2'],
        remainingChangeCount: 3,
      })
    ).toBe('Rejected 2 tracked changes in main.tex (3 remaining, revision r).\n')
    expect(
      formatOperationResultText('manage_history', {
        action: 'restore_file',
        filePath: 'main.tex',
        version: 4,
        docId: 'd2',
        previousDocId: 'd1',
        revision: 'r9',
        protocol: 'history-ot',
        trackChangesActive: false,
        contentMatches: true,
      })
    ).toBe('Restored main.tex to version 4 (revision r9).\n')
    expect(
      formatOperationResultText('manage_history', {
        action: 'restore_file',
        filePath: 'main.tex',
        version: 4,
        docId: 'd2',
        previousDocId: 'd1',
        revision: 'r9',
        protocol: 'history-ot',
        trackChangesActive: false,
        contentMatches: false,
      })
    ).toBe('Restored main.tex to version 4 (revision r9, text differs from version 4; read the file before editing).\n')
    // Empty or whitespace-only paths/sectionIds fall back cleanly without double spaces.
    expect(formatOperationResultText('write_file', OUTPUTS.write_file, { filePath: '' })).toBe(
      'Wrote document (revision r2).\n'
    )
    expect(formatOperationResultText('write_file', OUTPUTS.write_file, { filePath: '   \t ' })).toBe(
      'Wrote document (revision r2).\n'
    )
    expect(formatOperationResultText('create_file', OUTPUTS.create_file, { filePath: '' })).toBe(
      'Created document (revision r1).\n'
    )
    expect(formatOperationResultText('write_section', OUTPUTS.write_section, { filePath: '   ', sectionId: '' })).toBe(
      'Updated section (revision r2).\n'
    )
    expect(formatOperationResultText('add_comment', OUTPUTS.add_comment, { filePath: '' })).toBe(
      'Added comment thread t (revision r).\n'
    )
    expect(formatOperationResultText('add_comment', OUTPUTS.add_comment, { filePath: '   ' })).toBe(
      'Added comment thread t (revision r).\n'
    )
    expect(
      formatOperationResultText('manage_tracked_changes', { ...OUTPUTS.manage_tracked_changes, filePath: '   ' })
    ).toBe('Accepted 1 tracked change in document (0 remaining, revision r).\n')
    expect(
      formatOperationResultText('manage_history', {
        action: 'restore_file',
        filePath: '   ',
        version: 4,
        docId: 'd2',
        previousDocId: 'd1',
        revision: 'r9',
        protocol: 'history-ot',
        trackChangesActive: false,
        contentMatches: true,
      })
    ).toBe('Restored document to version 4 (revision r9).\n')
    // create_label has no revision -> exact JSON fallback.
    expect(formatOperationResultText('manage_history', OUTPUTS.manage_history)).toBeUndefined()
  })

  test('off-schema results return undefined so the runner falls back cleanly to JSON', () => {
    const renderedOps: OperationName[] = [
      'list_projects',
      'get_project_tree',
      'read_file',
      'search_project',
      'list_comments',
      'get_compile_log',
      'write_file',
      'create_file',
      'write_section',
      'add_comment',
      'set_comment_status',
      'manage_tracked_changes',
      'manage_history',
    ]
    for (const op of renderedOps) {
      expect(formatOperationResultText(op, null), `${op} null`).toBeUndefined()
      expect(formatOperationResultText(op, { unexpected: true }), `${op} bad`).toBeUndefined()
    }
    // Bogus enum values also fall back cleanly to JSON.
    expect(formatOperationResultText('write_file', { revision: 'r1', writeMode: 'bogus' })).toBeUndefined()
    expect(formatOperationResultText('create_file', { revision: 'r1', writeMode: 'bogus' })).toBeUndefined()
    expect(formatOperationResultText('write_section', { revision: 'r1', writeMode: 'bogus' })).toBeUndefined()
    expect(
      formatOperationResultText('list_comments', { threads: [{ id: 't1', status: 'bogus', messages: [] }] })
    ).toBeUndefined()
  })

  test('every operation without a text renderer prints the exact same bytes as JSON mode', async () => {
    const rendered = new Set<OperationName>([
      'list_projects',
      'get_project_tree',
      'read_file',
      'search_project',
      'list_comments',
      'get_compile_log',
      'write_file',
      'create_file',
      'write_section',
      'add_comment',
      'set_comment_status',
      'manage_tracked_changes',
    ])
    const fallbackOps = OPERATION_NAMES.filter(name => !rendered.has(name))
    expect(fallbackOps).toContain('manage_history') // OUTPUTS.manage_history is create_label (no revision)
    expect(fallbackOps).toContain('auth_status')
    expect(fallbackOps).toContain('compile_project')
    expect(fallbackOps).toContain('plan_sync')
    expect(fallbackOps).toContain('sync_directory')

    for (const name of fallbackOps) {
      const jsonRun = await runCli(['call', name, '--json', JSON.stringify(INPUTS[name]), '--format', 'json'])
      const textRun = await runCli(['call', name, '--json', JSON.stringify(INPUTS[name]), '--format', 'text'])
      expect(textRun.exitCode, name).toBe(jsonRun.exitCode)
      expect(textRun.stderr, name).toBe('')
      expect(textRun.stdout, name).toBe(jsonRun.stdout)
    }

    // schema and compile run --download also fall back to exact JSON bytes (including exit 6 partial).
    const schemaJson = await runCli(['schema', 'read_file', '--input', '--format', 'json'])
    const schemaText = await runCli(['schema', 'read_file', '--input', '--format', 'text'])
    expect(schemaText.exitCode).toBe(0)
    expect(schemaText.stdout).toBe(schemaJson.stdout)

    const partialFake = fakeServiceRuntime()
    partialFake.compile.downloadCompileOutput.mockRejectedValue(new McpError('NOT_FOUND', 'No PDF.'))
    const partialJson = await runCli(['compile', 'run', 'p', '--download', '/tmp/out.pdf', '--format', 'json'], {
      runtime: partialFake,
    })
    const partialText = await runCli(['compile', 'run', 'p', '--download', '/tmp/out.pdf', '--format', 'text'], {
      runtime: partialFake,
    })
    expect(partialText.exitCode).toBe(6)
    expect(partialText.stdout).toBe(partialJson.stdout)
  })
})

describe('text mode --progress and secrecy rules', () => {
  test('--progress in text mode writes plain lines to stderr with counts only', async () => {
    expect(formatProgressText(2, 5, 'Handled 2 of 5 files')).toBe('[2/5] Handled 2 of 5 files\n')

    const fake = fakeServiceRuntime()
    fake.sync.planSync.mockImplementation(
      async (
        _projectId: string,
        _localFolderPath: string,
        options?: { onProgress?: (progress: number, total: number, message: string) => Promise<void> }
      ) => {
        await options?.onProgress?.(1, 2, 'Handled 1 of 2 files')
        await options?.onProgress?.(2, 2, 'Handled 2 of 2 files')
        return OUTPUTS.plan_sync
      }
    )

    const run = await runCli(['sync', 'plan', 'p', '/tmp/paper', '--progress', '--format', 'text'], { runtime: fake })
    expect(run.exitCode).toBe(0)
    expect(run.stderr).toBe('[1/2] Handled 1 of 2 files\n[2/2] Handled 2 of 2 files\n')
    expect(JSON.parse(run.stdout)).toEqual(OUTPUTS.plan_sync)
  })

  test('--progress followed by a failure writes progress lines then text error block and empty stdout', async () => {
    const fake = fakeServiceRuntime()
    fake.sync.syncDirectory.mockImplementation(
      async (
        _projectId: string,
        _localFolderPath: string,
        options?: { onProgress?: (progress: number, total: number, message: string) => Promise<void> }
      ) => {
        await options?.onProgress?.(1, 3, 'Handled 1 of 3 files')
        throw new McpError('REMOTE_DRIFT', 'Project changed.', { details: { changed: 'remote' } })
      }
    )

    const run = await runCli(
      ['sync', 'apply', 'p', '/tmp/paper', '--mode', 'additive', '--unplanned', '--progress', '--format', 'text'],
      { runtime: fake }
    )
    expect(run.exitCode).toBe(4)
    expect(run.stdout).toBe('')
    expect(run.stderr).toContain('[1/3] Handled 1 of 3 files\nerror: Project changed. (REMOTE_DRIFT, exit 4)\n')
    expect(run.stderr).toContain('  changed: remote\n')
    expect(run.stderr).toContain('hint: ')
  })

  test('refused requests and errors in text mode never leak secrets, cookies, or comment bodies', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'overleaf-format-secret-'))
    tempDirs.push(dir)
    const cookiePath = join(dir, 'cookies.txt')
    const cookie = 'secret-cookie-value-9911'
    await writeFile(
      cookiePath,
      `# Netscape HTTP Cookie File\n.overleaf.test\tTRUE\t/\tTRUE\t2147483647\toverleaf.sid\t${cookie}\n`
    )
    if (process.platform !== 'win32') await chmod(cookiePath, 0o600)

    const secretComment = 'SECRET-COMMENT-BODY-8822'
    const badJson = await runCli(
      [
        'call',
        'reply_to_comment',
        '--json',
        JSON.stringify({ projectId: 'p', threadId: 't', contnet: secretComment }),
        '--format',
        'text',
      ],
      { env: { OVERLEAF_COOKIE_JAR_FILE: cookiePath } }
    )
    expect(badJson.exitCode).toBe(2)
    expect(badJson.stdout).toBe('')
    expect(badJson.stderr).toContain('(INVALID_ARGUMENT, exit 2)')
    expect(badJson.stderr).toContain('  unknownKeys: contnet\n')
    expect(badJson.stderr).not.toContain(secretComment)
    expect(badJson.stderr).not.toContain(cookie)
    expect(badJson.stderr).not.toContain(cookiePath)

    // Direct runOperationCommand call with invalid OVERLEAF_CLI_FORMAT exits 2 before createRuntime.
    const captured = recorder()
    const createRuntime = vi.fn()
    const code = await runOperationCommand(
      { kind: 'call', tool: 'auth_status', request: { from: 'none' }, progress: false },
      captured.io,
      { env: { OVERLEAF_CLI_FORMAT: 'bad-secret-fmt' }, createRuntime }
    )
    expect(code).toBe(2)
    expect(createRuntime).not.toHaveBeenCalled()
    expect(captured.stdout()).toBe('')
    expect(captured.stderr()).not.toContain('bad-secret-fmt')
  })
})
