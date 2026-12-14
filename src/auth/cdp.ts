import type { Readable, Writable } from 'node:stream'

import { McpError } from '../core/errors.js'

interface PendingCommand {
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
  timer: NodeJS.Timeout
}

interface CdpResponse {
  id?: number
  result?: unknown
  error?: { code?: number; message?: string }
}

/**
 * Minimal Chrome DevTools Protocol client for the interactive login flow, over the pipe Chrome
 * opens with `--remote-debugging-pipe`. Unlike a debugging port, no other local process can reach
 * it. Numeric command IDs are correlated while unrelated browser notifications are ignored.
 */
export class CdpClient {
  readonly #input: Writable
  readonly #pending = new Map<number, PendingCommand>()
  #buffered: Buffer = Buffer.alloc(0)
  #nextId = 1
  #closed = false

  /**
   * `input` is the pipe Chrome reads commands from (its file descriptor 3), `output` the one it
   * writes replies to (descriptor 4). Each message is JSON ended by a NUL byte, which neither
   * JSON text nor UTF-8 can otherwise contain.
   */
  constructor(input: Writable, output: Readable) {
    this.#input = input
    output.on('data', (chunk: Buffer) => this.#receive(chunk))
    const lost = (): void => {
      this.#closed = true
      this.#failAll(new McpError('OUTCOME_UNKNOWN', 'Chrome login connection closed.'))
    }
    output.on('close', lost)
    output.on('end', lost)
    output.on('error', lost)
    input.on('error', lost)
  }

  get closed(): boolean {
    return this.#closed
  }

  send<T>(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 5_000): Promise<T> {
    if (this.#closed || this.#input.writableEnded) {
      return Promise.reject(new McpError('OUTCOME_UNKNOWN', 'Chrome login connection is closed.'))
    }
    const id = this.#nextId++
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        reject(new McpError('TIMEOUT', `Chrome command timed out: ${method}`))
      }, timeoutMs)
      this.#pending.set(id, {
        resolve: value => resolve(value as T),
        reject,
        timer,
      })
      this.#input.write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`)
    })
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    this.#input.end()
    this.#failAll(new McpError('OUTCOME_UNKNOWN', 'Chrome login connection closed.'))
  }

  #receive(chunk: Buffer): void {
    this.#buffered = Buffer.concat([this.#buffered, chunk])
    let end = this.#buffered.indexOf(0)
    while (end !== -1) {
      this.#handleMessage(this.#buffered.subarray(0, end).toString('utf8'))
      this.#buffered = this.#buffered.subarray(end + 1)
      end = this.#buffered.indexOf(0)
    }
  }

  #handleMessage(payload: string): void {
    let message: CdpResponse
    try {
      message = JSON.parse(payload) as CdpResponse
    } catch {
      return
    }
    if (message.id === undefined) return
    const pending = this.#pending.get(message.id)
    if (!pending) return
    clearTimeout(pending.timer)
    this.#pending.delete(message.id)
    if (message.error) {
      pending.reject(
        new McpError('REMOTE_ERROR', message.error.message ?? 'Chrome rejected a login command.', {
          details: { protocolCode: message.error.code },
        })
      )
    } else {
      pending.resolve(message.result ?? {})
    }
  }

  #failAll(error: unknown): void {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.#pending.clear()
  }
}
