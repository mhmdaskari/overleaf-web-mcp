import { asMcpError } from '../core/errors.js'

/** A successful tool result: the value as `structuredContent`, mirrored as the JSON text block older clients read. */
export function successResult(value: unknown): Record<string, unknown> {
  return {
    content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    structuredContent: value,
  }
}

/** A failed tool result: the normalized `{ code, message, retryable, details? }` object as JSON text. */
export function failureResult(error: unknown): Record<string, unknown> {
  const normalized = asMcpError(error)
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(normalized.toJSON(), null, 2) }],
  }
}
