import { McpError } from '../core/errors.js'
import { contentHash } from '../core/revision.js'
import type { JoinedDocument } from '../protocol/project-connection.js'

/**
 * What one fresh observation shows after a write whose outcome is unconfirmed: the intended
 * state, the state from before the write, or a third state.
 */
export type RecoveryState = 'target' | 'original' | 'other'

export interface ObserveUnconfirmedWriteOptions<T> {
  /** One fresh observation, for example a join of the document on a new connection. */
  observe: () => Promise<T>
  /**
   * Classifies one observation. A throw is not an observation failure: it ends recovery at once
   * and reaches the caller unchanged.
   */
  classify: (observed: T) => RecoveryState | Promise<RecoveryState>
  /**
   * True for an observation error that ends recovery at once and reaches the caller unchanged,
   * such as one that would recur on every attempt. Any other observation error is retried.
   */
  rethrow?: (error: unknown) => boolean
  timeoutMs: number
  pollIntervalMs: number
  /** The error for a third state. It is thrown at the first sighting, without polling further. */
  onOther?: (observed: T) => McpError
  /** The error when the last observation of the window failed. */
  onUnobserved?: (cause: unknown) => McpError
}

export interface UnconfirmedWriteObservation<T> {
  /** `target`: the write is live. `original`: the state from before it was live to the end of the window. */
  state: 'target' | 'original'
  observed: T
}

/**
 * True for a submit error after which the update may or may not have applied: a timeout, a socket
 * lost after sending, or an `otUpdateError` other than too-large, which Overleaf can send after
 * applying the update, or for another client's update. Such a write is observed, never resent.
 */
export function isUnconfirmedWriteError(error: unknown): error is McpError {
  return error instanceof McpError && (error.code === 'TIMEOUT' || error.code === 'OUTCOME_UNKNOWN')
}

/**
 * True for a REST write failure after which the request may still have applied: a timeout, a
 * network failure or cut-off answer (`details.kind: "network"`), or HTTP 5xx, which Overleaf can
 * send after it acted. Any other failure is Overleaf refusing the request, so nothing changed.
 * Such a write is observed, never resent.
 */
export function isUnconfirmedHttpWriteError(error: unknown): boolean {
  if (isUnconfirmedWriteError(error)) return true
  if (!(error instanceof McpError) || error.code !== 'REMOTE_ERROR') return false
  const status = error.details?.status
  return error.details?.kind === 'network' || (typeof status === 'number' && status >= 500)
}

/** The known reason of an `otUpdateError` that left a write unconfirmed, for the error reporting it. */
export function refusedUpdateReason(error: unknown): string | undefined {
  if (!(error instanceof McpError) || error.details?.event !== 'otUpdateError') return undefined
  const reason = error.details.reason
  return typeof reason === 'string' ? reason : undefined
}

/** Whether a fresh join still shows the document exactly as it was before the write. */
export function isUnchangedDocument(live: JoinedDocument, before: JoinedDocument): boolean {
  return (
    live.protocol === before.protocol &&
    live.version === before.version &&
    contentHash(live.content) === contentHash(before.content)
  )
}

/**
 * The error for an unconfirmed write whose original state stayed live through the recovery
 * window: `TIMEOUT` after a timeout, otherwise `REMOTE_ERROR`, never retryable, with
 * `details.outcome: "not_applied"` after any details the caller gives.
 */
export function notAppliedError(
  submitError: unknown,
  message: string,
  details: Record<string, unknown> = {}
): McpError {
  const timedOut = submitError instanceof McpError && submitError.code === 'TIMEOUT'
  return new McpError(timedOut ? 'TIMEOUT' : 'REMOTE_ERROR', message, {
    retryable: false,
    details: { ...details, outcome: 'not_applied' },
  })
}

function defaultOther(): McpError {
  return new McpError('REVISION_CONFLICT', 'The live state changed after the unconfirmed write.', {
    retryable: false,
    details: { outcome: 'unknown' },
  })
}

const REPEATING_FAILURES = new Set<string>(['AUTH_EXPIRED', 'PERMISSION_DENIED', 'POLICY_DENIED'])

function defaultUnobserved(cause: unknown): McpError {
  return new McpError('OUTCOME_UNKNOWN', 'Could not observe the live state after the unconfirmed write.', { cause })
}

/**
 * Settles a write whose outcome is unconfirmed by observing it, never by sending it again.
 *
 * Observations repeat every `pollIntervalMs` until the target state is seen or `timeoutMs` has
 * passed; there is always at least one. A failed observation is retried within the window, unless
 * `rethrow` claims its error. `AUTH_EXPIRED`, `PERMISSION_DENIED`, and `POLICY_DENIED` end the
 * window at once, and `RATE_LIMITED` is observed once more at its end. The result is the target state as soon as it is seen, or the
 * original state when that was the last observation of the window. A third state throws
 * `onOther` (by default `REVISION_CONFLICT` with `details.outcome: "unknown"`), and a window whose
 * last observation failed throws `onUnobserved` (by default `OUTCOME_UNKNOWN`), because the write
 * could have applied after an earlier sighting of the original state. The caller reports an
 * original result with `notAppliedError`, unless it knows the write was acknowledged.
 *
 * The caller invalidates any cached connection first, so each observation starts fresh.
 */
export async function observeUnconfirmedWrite<T>(
  options: ObserveUnconfirmedWriteOptions<T>
): Promise<UnconfirmedWriteObservation<T>> {
  const deadline = Date.now() + options.timeoutMs
  // The last observation decides: an original sighting followed by a failed observation is unobserved.
  let last: { ok: true; observed: T } | { ok: false; error: unknown } | undefined
  let finalTry = false
  while (true) {
    try {
      last = { ok: true, observed: await options.observe() }
    } catch (error) {
      if (options.rethrow?.(error)) throw error
      last = { ok: false, error }
    }
    if (last.ok) {
      const state = await options.classify(last.observed)
      if (state === 'target') return { state, observed: last.observed }
      if (state === 'other') throw (options.onOther ?? defaultOther)(last.observed)
    }
    const code = !last.ok && last.error instanceof McpError ? last.error.code : undefined
    // Each observation joins afresh; a refusal that will repeat is not worth another join.
    if (code !== undefined && REPEATING_FAILURES.has(code)) break
    if (finalTry || Date.now() >= deadline) break
    // A rate-limited join is tried once more, at the end of the window.
    finalTry = code === 'RATE_LIMITED'
    await new Promise<void>(resolve =>
      setTimeout(resolve, finalTry ? Math.max(0, deadline - Date.now()) : options.pollIntervalMs)
    )
    if (!finalTry && Date.now() > deadline) break
  }

  if (last?.ok) return { state: 'original', observed: last.observed }
  throw (options.onUnobserved ?? defaultUnobserved)(last?.error)
}
