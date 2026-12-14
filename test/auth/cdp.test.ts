import { PassThrough } from 'node:stream'

import { describe, expect, test } from 'vitest'

import { CdpClient } from '../../src/auth/cdp.js'

/** A fake Chrome: what the client writes to `input`, and replies written to `output`. */
function pipePair() {
  const input = new PassThrough()
  const output = new PassThrough()
  const sent: Array<Record<string, unknown>> = []
  let pending = ''
  input.on('data', (chunk: Buffer) => {
    pending += chunk.toString('utf8')
    let end = pending.indexOf('\0')
    while (end !== -1) {
      sent.push(JSON.parse(pending.slice(0, end)) as Record<string, unknown>)
      pending = pending.slice(end + 1)
      end = pending.indexOf('\0')
    }
  })
  const reply = (message: unknown): void => {
    output.write(`${JSON.stringify(message)}\0`)
  }
  return { input, output, sent, reply }
}

const tick = async (): Promise<void> => await new Promise(resolve => setImmediate(resolve))

describe('Chrome DevTools Protocol client', () => {
  test('correlates command responses and carries a target session ID, each frame ended by NUL', async () => {
    const { input, output, sent, reply } = pipePair()
    const client = new CdpClient(input, output)

    const answer = client.send<{ ok: boolean }>('Page.enable', {}, 'session-1')
    await tick()
    expect(sent).toEqual([{ id: 1, method: 'Page.enable', params: {}, sessionId: 'session-1' }])
    reply({ method: 'Target.targetCreated', params: {} })
    reply({ id: 1, result: { ok: true } })

    await expect(answer).resolves.toEqual({ ok: true })
    client.close()
  })

  test('joins a reply split across chunks and splits replies sent together', async () => {
    const { input, output } = pipePair()
    const client = new CdpClient(input, output)

    const first = client.send<{ value: string }>('Runtime.evaluate')
    const second = client.send<{ value: string }>('Runtime.evaluate')
    const one = Buffer.from(`${JSON.stringify({ id: 1, result: { value: 'café' } })}\0`, 'utf8')
    // Split inside the two-byte é, then send the second reply joined to the end of the first.
    const cut = one.indexOf(0xc3) + 1
    output.write(one.subarray(0, cut))
    await tick()
    output.write(
      Buffer.concat([one.subarray(cut), Buffer.from(`${JSON.stringify({ id: 2, result: { value: 'b' } })}\0`)])
    )

    await expect(first).resolves.toEqual({ value: 'café' })
    await expect(second).resolves.toEqual({ value: 'b' })
    client.close()
  })

  test('surfaces protocol errors without leaking requests', async () => {
    const { input, output, reply } = pipePair()
    const client = new CdpClient(input, output)

    const answer = client.send('Storage.getCookies')
    await tick()
    reply({ id: 1, error: { code: -32_000, message: 'rejected' } })

    await expect(answer).rejects.toThrow(/rejected/u)
    client.close()
  })

  test('fails pending commands and refuses new ones once Chrome closes the pipe', async () => {
    const { input, output } = pipePair()
    const client = new CdpClient(input, output)

    const answer = client.send('Target.getTargets')
    output.end()
    output.resume()

    await expect(answer).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    expect(client.closed).toBe(true)
    await expect(client.send('Target.getTargets')).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
  })
})
