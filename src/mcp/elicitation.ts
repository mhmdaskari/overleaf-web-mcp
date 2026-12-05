import { randomUUID } from 'node:crypto'

import {
  CLIENT_CAPABILITIES_META_KEY,
  inputRequired,
  inputResponse,
  type ClientCapabilities,
  type ElicitRequestFormParams,
  type ElicitResult,
  type InputRequiredResult,
  type RequestOptions,
} from '@modelcontextprotocol/server'

import type { ProgressReporter } from '../contracts/context.js'
import { isSignInCapable, type OverleafServiceRuntime, type SignInCapable } from '../contracts/service.js'
import { asMcpError, McpError } from '../core/errors.js'
import { failureResult as failure, successResult } from './results.js'
import type { ToolCallExtra } from './tools.js'

/** Key under which 2026-07-28 multi-round-trip sign-in elicitation is requested and answered. */
export const SIGN_IN_ELICITATION_KEY = 'signIn'

export const SIGN_IN_ELICITATION_MESSAGE =
  'There is no working Overleaf session. Open a browser window on this computer to sign in to Overleaf?'

/**
 * Explicit boolean confirmation schema (never empty `properties: {}`, which some MCP clients
 * auto-accept without prompting) with zero sensitive fields.
 */
export const SIGN_IN_ELICITATION_SCHEMA: ElicitRequestFormParams['requestedSchema'] = {
  type: 'object',
  properties: {
    confirm: {
      type: 'boolean',
      title: 'Open Overleaf sign-in window',
      description: 'Open a dedicated browser window on this computer to sign in to Overleaf.',
      // Unchecked, so a client that fills in defaults (`elicitation.form.applyDefaults`) never turns
      // an empty accept into a yes.
      default: false,
    },
  },
  required: ['confirm'],
}

/**
 * How long a 2025-era client has to answer the prompt. People answer it, so the SDK's 60-second
 * request default is too short; this matches the SDK's own legacy input-required shim.
 */
export const SIGN_IN_ELICITATION_TIMEOUT_MS = 600_000

/** Result returned by an MCP tool handler: a normal/error tool result or a 2026-07-28 input-required result. */
export type ToolHandlerResult = Record<string, unknown> | InputRequiredResult

/** The per-request MCP context a tool handler receives, read for capability detection and dual-era elicitation. */
export type ElicitationExtra = ToolCallExtra

/** Runs the operation again, optionally reporting progress through `onProgress` instead of the call's own reporter. */
export type RetryRead = (onProgress?: ProgressReporter) => Promise<unknown>

export interface SignInElicitationOptions {
  /** Whether the `sign_in` tool is listed on this session, so waiting messages name it only then. */
  offersSignInTool?: boolean | undefined
  /** Reads the `initialize`-scoped capabilities on 2025-era connections. */
  getClientCapabilities?: (() => ClientCapabilities | undefined) | undefined
}

export interface SignInElicitationCoordinator {
  /**
   * Handles the 2026-07-28 retry round for a pending sign-in elicitation, returning `undefined`
   * when this call carries no `requestState` or `inputResponses` continuation metadata, and
   * returning `INVALID_ARGUMENT` when continuation metadata is invalid, expired, or bound to a
   * different tool.
   */
  resume(
    toolName: string,
    isReadOnly: boolean,
    extra: ElicitationExtra | undefined,
    retryRead: RetryRead,
    onProgress: ProgressReporter | undefined
  ): Promise<ToolHandlerResult | undefined>
  /**
   * Handles a failed operation tool call, offering sign-in via form-mode elicitation at most once
   * per session when eligible, and otherwise returning the normalized error unchanged.
   */
  onError(
    toolName: string,
    isReadOnly: boolean,
    error: unknown,
    extra: ElicitationExtra | undefined,
    retryRead: RetryRead,
    onProgress: ProgressReporter | undefined
  ): Promise<ToolHandlerResult>
}

interface PendingElicitation {
  readonly token: string
  readonly toolName: string
  readonly error: McpError
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Whether the client declared form-mode elicitation: `{ form: ... }`, `{ form: ..., url: ... }`,
 * or the pre-mode bare `{}` form; rejects absent capabilities, URL-only `{ url: ... }`, and
 * unknown future modes without `form`.
 */
export function supportsFormElicitation(capabilities: ClientCapabilities | undefined): boolean {
  if (!isRecord(capabilities)) return false
  const elicitation = capabilities.elicitation
  if (!isRecord(elicitation)) return false
  if (elicitation.form !== undefined) return isRecord(elicitation.form)
  return Object.keys(elicitation).length === 0
}

function clientCapabilitiesOf(
  extra: ElicitationExtra | undefined,
  getClientCapabilities: (() => ClientCapabilities | undefined) | undefined
): ClientCapabilities | undefined {
  const envelope = extra?.mcpReq?.envelope
  if (envelope !== undefined) {
    const fromEnvelope = envelope[CLIENT_CAPABILITIES_META_KEY]
    return isRecord(fromEnvelope) ? fromEnvelope : undefined
  }
  return getClientCapabilities?.()
}

function canSignIn(runtime: OverleafServiceRuntime): runtime is OverleafServiceRuntime & SignInCapable {
  if (!isSignInCapable(runtime)) return false
  return runtime.policy === undefined || runtime.policy.allowsEffect('sign-in')
}

function isConfirmed(result: { action: string; content?: Record<string, unknown> | undefined }): boolean {
  return result.action === 'accept' && result.content?.confirm === true
}

function isPartialMutationAuthError(error: McpError): boolean {
  const details = error.details
  if (details === undefined) return false
  return (
    details.projectId !== undefined ||
    details.applied !== undefined ||
    details.created !== undefined ||
    details.outcome !== undefined
  )
}

/** The advice SessionRuntime appends to a failed sign-in, which names a tool this session may not list. */
const SIGN_IN_AGAIN_ADVICE = 'Ask the user before calling sign_in again.'
const LOGIN_AGAIN_ADVICE = 'Ask the user before trying again, or ask them to run `npx overleaf-web-mcp login`.'

/** Points a failed sign-in's advice at `login` when this session does not list `sign_in`. */
function signInFailure(error: unknown, offersSignInTool: boolean): unknown {
  if (offersSignInTool || !(error instanceof McpError) || !error.message.endsWith(SIGN_IN_AGAIN_ADVICE)) return error
  return new McpError(error.code, `${error.message.slice(0, -SIGN_IN_AGAIN_ADVICE.length)}${LOGIN_AGAIN_ADVICE}`, {
    retryable: error.retryable,
    ...(error.details === undefined ? {} : { details: error.details }),
    cause: error,
  })
}

async function completeSignIn(
  runtime: SignInCapable,
  isReadOnly: boolean,
  retryRead: RetryRead,
  onProgress: ProgressReporter | undefined,
  offersSignInTool: boolean
): Promise<Record<string, unknown>> {
  // MCP progress must only increase, so the re-run continues where sign-in left off.
  let last = 0
  const signInProgress: ProgressReporter | undefined =
    onProgress === undefined
      ? undefined
      : async (progress, total, message) => {
          last = progress
          await onProgress(progress, total, message)
        }
  let signedIn
  try {
    signedIn = await runtime.signIn(signInProgress)
  } catch (signInError) {
    return failure(signInFailure(signInError, offersSignInTool))
  }
  if (signedIn.status === 'waiting') {
    const message = offersSignInTool
      ? 'The Overleaf sign-in window is open. Ask the user to finish signing in, then call sign_in or try again.'
      : 'The Overleaf sign-in window is open. Ask the user to finish signing in, then try again.'
    return failure(
      new McpError('AUTH_EXPIRED', message, {
        details: { reason: 'sign_in_in_progress', deadline: signedIn.deadline },
      })
    )
  }
  if (!isReadOnly) {
    return failure(
      new McpError(
        'AUTH_EXPIRED',
        'Signed in to Overleaf. This call was not run automatically because it can change state; call it again to proceed.',
        { retryable: true, details: { reason: 'sign_in_completed' } }
      )
    )
  }
  try {
    const value = await retryRead(
      onProgress === undefined
        ? undefined
        : async (progress, total, message) => await onProgress(last + progress, last + total, message)
    )
    return successResult(value)
  } catch (retryError) {
    return failure(retryError)
  }
}

/**
 * Coordinates once-per-session MCP form-mode sign-in elicitation for operation tools.
 *
 * Uses push `elicitInput()` on 2025-era connections (so client rejections fall back cleanly to
 * the original `AUTH_EXPIRED` JSON rather than the SDK legacy shim's plain-text error) and
 * multi-round-trip `inputRequired(...)` with a single-use `requestState` nonce on 2026-07-28.
 */
export function createSignInElicitation(
  runtime: OverleafServiceRuntime,
  options: SignInElicitationOptions = {}
): SignInElicitationCoordinator {
  const offersSignInTool = options.offersSignInTool ?? false
  let offered = false
  let pending: PendingElicitation | undefined

  return {
    async resume(toolName, isReadOnly, extra, retryRead, onProgress) {
      const state = extra?.mcpReq?.requestState?.()
      const hasInputResponses = extra?.mcpReq?.inputResponses !== undefined
      if (state === undefined && !hasInputResponses) return undefined
      if (
        pending === undefined ||
        typeof state !== 'string' ||
        state !== pending.token ||
        pending.toolName !== toolName
      ) {
        return failure(
          new McpError('INVALID_ARGUMENT', 'Invalid or expired requestState.', {
            details: { reason: 'invalid_request_state' },
          })
        )
      }
      const current = pending
      pending = undefined
      const response = inputResponse(extra?.mcpReq?.inputResponses, SIGN_IN_ELICITATION_KEY)
      if (response.kind !== 'elicit' || !isConfirmed(response)) return failure(current.error)
      if (!canSignIn(runtime)) return failure(current.error)
      return await completeSignIn(runtime, isReadOnly, retryRead, onProgress, offersSignInTool)
    },

    async onError(toolName, isReadOnly, error, extra, retryRead, onProgress) {
      const normalized = asMcpError(error)
      if (
        normalized.code !== 'AUTH_EXPIRED' ||
        normalized.details?.reason === 'sign_in_in_progress' ||
        isPartialMutationAuthError(normalized) ||
        !canSignIn(runtime) ||
        offered ||
        !supportsFormElicitation(clientCapabilitiesOf(extra, options.getClientCapabilities))
      ) {
        return failure(normalized)
      }

      const isModern = extra?.mcpReq?.envelope !== undefined
      const elicitInput = extra?.mcpReq?.elicitInput
      if (!isModern && elicitInput === undefined) return failure(normalized)

      // Set synchronously before awaiting or returning so concurrent or subsequent calls never re-prompt.
      offered = true

      if (isModern) {
        const token = randomUUID()
        pending = { token, toolName, error: normalized }
        return inputRequired({
          inputRequests: {
            [SIGN_IN_ELICITATION_KEY]: inputRequired.elicit({
              message: SIGN_IN_ELICITATION_MESSAGE,
              requestedSchema: SIGN_IN_ELICITATION_SCHEMA,
            }),
          },
          requestState: token,
        })
      }

      let response: ElicitResult
      try {
        const requestOptions: RequestOptions = {
          ...(extra?.mcpReq?.signal === undefined ? {} : { signal: extra.mcpReq.signal }),
          ...(extra?.mcpReq?.id === undefined ? {} : { relatedRequestId: extra.mcpReq.id }),
          timeout: SIGN_IN_ELICITATION_TIMEOUT_MS,
        }
        response = await elicitInput!(
          {
            mode: 'form',
            message: SIGN_IN_ELICITATION_MESSAGE,
            requestedSchema: SIGN_IN_ELICITATION_SCHEMA,
          },
          requestOptions
        )
      } catch {
        return failure(normalized)
      }

      if (!isConfirmed(response)) return failure(normalized)
      return await completeSignIn(runtime, isReadOnly, retryRead, onProgress, offersSignInTool)
    },
  }
}
