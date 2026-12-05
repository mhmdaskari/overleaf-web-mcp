import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Client, InMemoryTransport, type ClientOptions } from '@modelcontextprotocol/client'
import { CLIENT_CAPABILITIES_META_KEY, type ClientCapabilities, type ElicitResult } from '@modelcontextprotocol/server'
import { describe, expect, test, vi } from 'vitest'

import { readConfig } from '../../src/config.js'
import type { ProgressReporter } from '../../src/contracts/context.js'
import type { SignInResult } from '../../src/contracts/service.js'
import { McpError } from '../../src/core/errors.js'
import { AccessPolicy } from '../../src/core/policy.js'
import {
  createSignInElicitation,
  SIGN_IN_ELICITATION_KEY,
  SIGN_IN_ELICITATION_MESSAGE,
  SIGN_IN_ELICITATION_SCHEMA,
  SIGN_IN_ELICITATION_TIMEOUT_MS,
  supportsFormElicitation,
} from '../../src/mcp/elicitation.js'
import { createMcpServer, serveOverStdio } from '../../src/server.js'
import { SessionRuntime } from '../../src/session-runtime.js'
import { fakeServiceRuntime } from '../helpers/fake-runtime.js'
import { OUTPUTS } from '../helpers/operation-outputs.js'

const SIGNED_IN: SignInResult = {
  ...OUTPUTS.auth_status,
  status: 'signed_in',
  alreadySignedIn: false,
}

type ProtocolCase = {
  label: string
  clientOptions: (capabilities?: ClientCapabilities) => ClientOptions
}

const PROTOCOL_CASES: readonly ProtocolCase[] = [
  {
    label: '2025-11-25',
    clientOptions: capabilities => ({
      supportedProtocolVersions: ['2025-11-25'],
      ...(capabilities === undefined ? {} : { capabilities }),
    }),
  },
  {
    label: '2026-07-28',
    clientOptions: capabilities => ({
      versionNegotiation: { mode: { pin: '2026-07-28' as const } },
      ...(capabilities === undefined ? {} : { capabilities }),
    }),
  },
]

function expiredError(
  message = 'There is no working Overleaf session. Run `npx overleaf-web-mcp login` and sign in again.',
  details?: Record<string, unknown>
): McpError {
  return new McpError('AUTH_EXPIRED', message, details === undefined ? {} : { details })
}

function signInRuntime(
  overrides: {
    signIn?: (onProgress?: ProgressReporter) => Promise<SignInResult>
    policy?: AccessPolicy
  } = {}
) {
  const base = fakeServiceRuntime()
  const signIn = vi.fn(overrides.signIn ?? (async () => SIGNED_IN))
  return {
    ...base,
    ...(overrides.policy === undefined ? {} : { policy: overrides.policy }),
    signIn,
  }
}

function parseErrorResult(result: { isError?: boolean | undefined; content?: unknown }): Record<string, unknown> {
  expect(result.isError).toBe(true)
  const [block] = result.content as Array<{ type: string; text: string }>
  expect(block?.type).toBe('text')
  return JSON.parse(block!.text) as Record<string, unknown>
}

async function connectServed(
  runtime: Parameters<typeof serveOverStdio>[0],
  clientOptions: ClientOptions,
  serverOptions: Parameters<typeof serveOverStdio>[2] = {}
) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const connection = serveOverStdio(runtime, serverTransport, serverOptions)
  const client = new Client({ name: 'elicitation-test', version: '1.0.0' }, clientOptions)
  await client.connect(clientTransport)
  return {
    client,
    close: async () => {
      await client.close()
      await connection.close()
    },
  }
}

describe('supportsFormElicitation and schema contract', () => {
  test('accepts form-mode and legacy bare capabilities, rejects missing, URL-only, and unknown future modes', () => {
    expect(supportsFormElicitation({ elicitation: { form: {} } })).toBe(true)
    expect(supportsFormElicitation({ elicitation: { form: { applyDefaults: true } } })).toBe(true)
    expect(supportsFormElicitation({ elicitation: { form: {}, url: {} } })).toBe(true)
    expect(supportsFormElicitation({ elicitation: { form: {}, futureMode: {} } })).toBe(true)
    expect(supportsFormElicitation({ elicitation: {} })).toBe(true)

    expect(supportsFormElicitation(undefined)).toBe(false)
    expect(supportsFormElicitation(null as unknown as ClientCapabilities)).toBe(false)
    expect(supportsFormElicitation({})).toBe(false)
    expect(supportsFormElicitation({ elicitation: undefined })).toBe(false)
    expect(supportsFormElicitation({ elicitation: null } as unknown as ClientCapabilities)).toBe(false)
    expect(supportsFormElicitation({ elicitation: [] } as unknown as ClientCapabilities)).toBe(false)
    expect(supportsFormElicitation({ elicitation: 'form' } as unknown as ClientCapabilities)).toBe(false)
    expect(supportsFormElicitation({ elicitation: { url: {} } })).toBe(false)
    expect(supportsFormElicitation({ elicitation: { futureMode: {} } })).toBe(false)
    expect(supportsFormElicitation({ elicitation: { form: null, url: {} } } as unknown as ClientCapabilities)).toBe(
      false
    )
  })

  test('requests an explicit boolean confirmation field and zero sensitive fields', () => {
    expect(SIGN_IN_ELICITATION_SCHEMA.type).toBe('object')
    expect(Object.keys(SIGN_IN_ELICITATION_SCHEMA.properties)).toEqual(['confirm'])
    expect(SIGN_IN_ELICITATION_SCHEMA.properties.confirm).toMatchObject({
      type: 'boolean',
      default: false,
    })
    expect(SIGN_IN_ELICITATION_SCHEMA.required).toEqual(['confirm'])
    const serialized = JSON.stringify(SIGN_IN_ELICITATION_SCHEMA).toLowerCase()
    for (const forbidden of ['password', 'cookie', 'token', 'secret', 'email']) {
      expect(serialized).not.toContain(forbidden)
    }
  })
})

describe('MCP sign-in elicitation', () => {
  test.each([
    [
      '2025-11-25 with form capability',
      { supportedProtocolVersions: ['2025-11-25'], capabilities: { elicitation: { form: {} } } },
    ],
    [
      '2025-06-18 with legacy bare elicitation capability',
      { supportedProtocolVersions: ['2025-06-18'], capabilities: { elicitation: {} } },
    ],
    [
      '2026-07-28 with form capability',
      { versionNegotiation: { mode: { pin: '2026-07-28' as const } }, capabilities: { elicitation: { form: {} } } },
    ],
    [
      '2026-07-28 with legacy bare elicitation capability',
      { versionNegotiation: { mode: { pin: '2026-07-28' as const } }, capabilities: { elicitation: {} } },
    ],
    [
      '2026-07-28 with form + url capability',
      {
        versionNegotiation: { mode: { pin: '2026-07-28' as const } },
        capabilities: { elicitation: { form: { applyDefaults: true }, url: {} } },
      },
    ],
  ])('prompts once, signs in, and re-runs a read-only tool on accept (%s)', async (_label, clientOptions) => {
    const runtime = signInRuntime()
    runtime.account.listProjects.mockRejectedValueOnce(expiredError())
    const { client, close } = await connectServed(runtime, clientOptions)

    const prompts: Array<{ method: string; params: Record<string, unknown> }> = []
    client.setRequestHandler('elicitation/create', async request => {
      prompts.push({ method: request.method, params: request.params })
      return { action: 'accept', content: { confirm: true } }
    })

    const result = await client.callTool({ name: 'list_projects', arguments: {} })
    expect(result.isError).toBeFalsy()
    expect(result.structuredContent).toEqual(OUTPUTS.list_projects)
    expect(prompts).toHaveLength(1)
    expect(prompts[0]!.params).toMatchObject({
      mode: 'form',
      message: SIGN_IN_ELICITATION_MESSAGE,
      requestedSchema: SIGN_IN_ELICITATION_SCHEMA,
    })
    expect(runtime.signIn).toHaveBeenCalledTimes(1)
    expect(runtime.account.listProjects).toHaveBeenCalledTimes(2)
    await close()
  })

  test.each(PROTOCOL_CASES)(
    'returns the retry failure without a second elicitation if re-running the read-only tool throws AUTH_EXPIRED ($label)',
    async ({ clientOptions }) => {
      const runtime = signInRuntime()
      const retryErr = expiredError('Still expired after sign-in.')
      runtime.authStatus.mockRejectedValueOnce(expiredError())
      runtime.authStatus.mockRejectedValueOnce(retryErr)
      const { client, close } = await connectServed(runtime, clientOptions({ elicitation: { form: {} } }))

      const handler = vi.fn(async (): Promise<ElicitResult> => ({ action: 'accept', content: { confirm: true } }))
      client.setRequestHandler('elicitation/create', handler)

      const result = await client.callTool({ name: 'auth_status', arguments: {} })
      expect(parseErrorResult(result)).toEqual(retryErr.toJSON())
      expect(handler).toHaveBeenCalledTimes(1)
      expect(runtime.signIn).toHaveBeenCalledTimes(1)
      expect(runtime.authStatus).toHaveBeenCalledTimes(2)
      await close()
    }
  )

  test.each(PROTOCOL_CASES)(
    'does not elicit for a client without elicitation capability ($label)',
    async ({ clientOptions }) => {
      const runtime = signInRuntime()
      const err = expiredError()
      runtime.authStatus.mockRejectedValueOnce(err)
      const { client, close } = await connectServed(runtime, clientOptions({}))

      const result = await client.callTool({ name: 'auth_status', arguments: {} })
      expect(parseErrorResult(result)).toEqual(err.toJSON())
      expect(runtime.signIn).not.toHaveBeenCalled()
      expect(runtime.authStatus).toHaveBeenCalledTimes(1)
      await close()
    }
  )

  test.each(PROTOCOL_CASES)(
    'does not elicit for a client that only declares URL-mode elicitation ($label)',
    async ({ clientOptions }) => {
      const runtime = signInRuntime()
      const err = expiredError()
      runtime.authStatus.mockRejectedValueOnce(err)
      const { client, close } = await connectServed(runtime, clientOptions({ elicitation: { url: {} } }))

      const handler = vi.fn(async (): Promise<ElicitResult> => ({ action: 'accept', content: { confirm: true } }))
      client.setRequestHandler('elicitation/create', handler)

      const result = await client.callTool({ name: 'auth_status', arguments: {} })
      expect(parseErrorResult(result)).toEqual(err.toJSON())
      expect(handler).not.toHaveBeenCalled()
      expect(runtime.signIn).not.toHaveBeenCalled()
      await close()
    }
  )

  test.each(PROTOCOL_CASES)(
    'does not elicit for a client that only declares an unknown future elicitation mode ($label)',
    async ({ clientOptions }) => {
      const runtime = signInRuntime()
      const err = expiredError()
      runtime.authStatus.mockRejectedValueOnce(err)
      const { client, close } = await connectServed(runtime, clientOptions({ elicitation: { futureMode: {} } }))

      const handler = vi.fn(async (): Promise<ElicitResult> => ({ action: 'accept', content: { confirm: true } }))
      client.setRequestHandler('elicitation/create', handler)

      const result = await client.callTool({ name: 'auth_status', arguments: {} })
      expect(parseErrorResult(result)).toEqual(err.toJSON())
      expect(handler).not.toHaveBeenCalled()
      expect(runtime.signIn).not.toHaveBeenCalled()
      await close()
    }
  )

  test('does not burn the 2025-era session budget when capabilities only declare an unknown future mode', async () => {
    const runtime = signInRuntime()
    const err = expiredError('No session.')
    let capabilities: ClientCapabilities = { elicitation: { futureMode: {} } }
    const coordinator = createSignInElicitation(runtime, {
      getClientCapabilities: () => capabilities,
    })
    const elicitInput = vi.fn(async (): Promise<ElicitResult> => ({ action: 'accept', content: { confirm: true } }))

    const unsupported = await coordinator.onError(
      'list_projects',
      true,
      err,
      { mcpReq: { elicitInput } },
      async () => OUTPUTS.list_projects,
      undefined
    )
    expect(parseErrorResult(unsupported as Record<string, unknown>)).toEqual(err.toJSON())
    expect(elicitInput).not.toHaveBeenCalled()
    expect(runtime.signIn).not.toHaveBeenCalled()

    // Budget must still be intact if a subsequent call sees form-mode elicitation.
    capabilities = { elicitation: { form: {} } }
    const eligible = await coordinator.onError(
      'list_projects',
      true,
      err,
      { mcpReq: { elicitInput } },
      async () => OUTPUTS.list_projects,
      undefined
    )
    expect((eligible as { isError?: boolean }).isError).toBeFalsy()
    expect((eligible as { structuredContent?: unknown }).structuredContent).toEqual(OUTPUTS.list_projects)
    expect(elicitInput).toHaveBeenCalledTimes(1)
    expect(runtime.signIn).toHaveBeenCalledTimes(1)
  })

  test.each([
    { capabilities: undefined, prompts: false },
    { capabilities: {}, prompts: false },
    { capabilities: { elicitation: { url: {} } }, prompts: false },
    { capabilities: { elicitation: { futureMode: {} } }, prompts: false },
    { capabilities: { elicitation: {} }, prompts: true },
    { capabilities: { elicitation: { form: {} } }, prompts: true },
  ] as Array<{ capabilities: ClientCapabilities | undefined; prompts: boolean }>)(
    'reads 2025-era initialize capabilities $capabilities (prompts: $prompts)',
    async ({ capabilities, prompts }) => {
      const runtime = signInRuntime()
      const err = expiredError('No session.')
      const coordinator = createSignInElicitation(runtime, { getClientCapabilities: () => capabilities })
      const elicitInput = vi.fn(async (): Promise<ElicitResult> => ({ action: 'decline' }))

      const result = await coordinator.onError(
        'list_projects',
        true,
        err,
        { mcpReq: { elicitInput } },
        async () => OUTPUTS.list_projects,
        undefined
      )
      expect(parseErrorResult(result as Record<string, unknown>)).toEqual(err.toJSON())
      expect(elicitInput).toHaveBeenCalledTimes(prompts ? 1 : 0)
      expect(runtime.signIn).not.toHaveBeenCalled()
    }
  )

  test.each(
    PROTOCOL_CASES.flatMap(protocol =>
      (
        [
          ['decline', { action: 'decline' }],
          ['cancel', { action: 'cancel' }],
          ['accept with confirm: false', { action: 'accept', content: { confirm: false } }],
        ] as const
      ).map(([outcome, response]) => ({ protocol, outcome, response }))
    )
  )(
    'opens nothing and returns the original AUTH_EXPIRED verbatim on $outcome ($protocol.label)',
    async ({ protocol, response }) => {
      const runtime = signInRuntime()
      const err = expiredError('Session expired.', { reason: 'invalid_session' })
      runtime.account.listProjects.mockRejectedValueOnce(err)
      const { client, close } = await connectServed(runtime, protocol.clientOptions({ elicitation: { form: {} } }))

      const handler = vi.fn(async (): Promise<ElicitResult> => response)
      client.setRequestHandler('elicitation/create', handler)

      const result = await client.callTool({ name: 'list_projects', arguments: {} })
      expect(parseErrorResult(result)).toEqual(err.toJSON())
      expect(handler).toHaveBeenCalledTimes(1)
      expect(runtime.signIn).not.toHaveBeenCalled()
      expect(runtime.account.listProjects).toHaveBeenCalledTimes(1)
      await close()
    }
  )

  test.each(PROTOCOL_CASES)(
    'opens nothing when a client that applies defaults accepts with empty content ($label)',
    async ({ clientOptions }) => {
      const runtime = signInRuntime()
      const err = expiredError('Session expired.')
      runtime.account.listProjects.mockRejectedValueOnce(err)
      const { client, close } = await connectServed(
        runtime,
        clientOptions({ elicitation: { form: { applyDefaults: true } } })
      )

      const handler = vi.fn(async (): Promise<ElicitResult> => ({ action: 'accept', content: {} }))
      client.setRequestHandler('elicitation/create', handler)

      const result = await client.callTool({ name: 'list_projects', arguments: {} })
      expect(parseErrorResult(result)).toEqual(err.toJSON())
      expect(handler).toHaveBeenCalledTimes(1)
      expect(runtime.signIn).not.toHaveBeenCalled()
      expect(runtime.account.listProjects).toHaveBeenCalledTimes(1)
      await close()
    }
  )

  test('spends the session budget when a 2026-07-28 client cannot answer the prompt', async () => {
    const runtime = signInRuntime()
    const secondErr = expiredError('Still no session saved.')
    runtime.account.listProjects.mockRejectedValueOnce(expiredError('No session saved.'))
    runtime.authStatus.mockRejectedValueOnce(secondErr)
    const { client, close } = await connectServed(runtime, {
      versionNegotiation: { mode: { pin: '2026-07-28' } },
      capabilities: { elicitation: { form: {} } },
    })

    const handler = vi.fn(async (): Promise<ElicitResult> => {
      throw new Error('Elicitations are disabled by approval_policy')
    })
    client.setRequestHandler('elicitation/create', handler)

    await expect(client.callTool({ name: 'list_projects', arguments: {} })).rejects.toThrow()
    expect(handler).toHaveBeenCalledTimes(1)

    const second = await client.callTool({ name: 'auth_status', arguments: {} })
    expect(parseErrorResult(second)).toEqual(secondErr.toJSON())
    expect(handler).toHaveBeenCalledTimes(1)
    expect(runtime.signIn).not.toHaveBeenCalled()
    expect(runtime.account.listProjects).toHaveBeenCalledTimes(1)
    await close()
  })

  test('falls back to valid original AUTH_EXPIRED JSON when a 2025-era client rejects elicitation/create (Codex policy-off)', async () => {
    const runtime = signInRuntime()
    const err = expiredError('No session saved.')
    const secondErr = expiredError('Still no session saved.')
    runtime.account.listProjects.mockRejectedValueOnce(err).mockRejectedValueOnce(secondErr)
    const { client, close } = await connectServed(runtime, {
      supportedProtocolVersions: ['2025-11-25'],
      capabilities: { elicitation: { form: {} } },
    })

    const handler = vi.fn(async () => {
      throw new Error('Elicitations are disabled by approval_policy')
    })
    client.setRequestHandler('elicitation/create', handler)

    const result = await client.callTool({ name: 'list_projects', arguments: {} })
    // Must be our exact structured JSON error, never LegacyInputRequiredShim plain text.
    expect(parseErrorResult(result)).toEqual(err.toJSON())
    // A subsequent call in the same session does not re-send a rejected elicitation.
    const second = await client.callTool({ name: 'list_projects', arguments: {} })
    expect(parseErrorResult(second)).toEqual(secondErr.toJSON())
    expect(handler).toHaveBeenCalledTimes(1)
    expect(runtime.signIn).not.toHaveBeenCalled()
    await close()
  })

  test.each(PROTOCOL_CASES)(
    'prompts at most once per session across sequential AUTH_EXPIRED calls ($label)',
    async ({ clientOptions }) => {
      const runtime = signInRuntime()
      const firstErr = expiredError('First expired.')
      const secondErr = expiredError('Second expired.')
      runtime.account.listProjects.mockRejectedValueOnce(firstErr).mockRejectedValueOnce(secondErr)
      const { client, close } = await connectServed(runtime, clientOptions({ elicitation: { form: {} } }))

      const handler = vi.fn(async (): Promise<ElicitResult> => ({ action: 'decline' }))
      client.setRequestHandler('elicitation/create', handler)

      const first = await client.callTool({ name: 'list_projects', arguments: {} })
      const second = await client.callTool({ name: 'list_projects', arguments: {} })
      expect(parseErrorResult(first)).toEqual(firstErr.toJSON())
      expect(parseErrorResult(second)).toEqual(secondErr.toJSON())
      expect(handler).toHaveBeenCalledTimes(1)
      expect(runtime.signIn).not.toHaveBeenCalled()
      await close()
    }
  )

  test('prompts at most once for concurrent AUTH_EXPIRED calls on 2025-11-25', async () => {
    const runtime = signInRuntime()
    const errA = expiredError('Expired A.')
    const errB = expiredError('Expired B.')
    runtime.account.listProjects.mockRejectedValueOnce(errA)
    runtime.authStatus.mockRejectedValueOnce(errB)
    const { client, close } = await connectServed(runtime, {
      supportedProtocolVersions: ['2025-11-25'],
      capabilities: { elicitation: { form: {} } },
    })

    let releasePrompt!: (result: ElicitResult) => void
    let promptStarted!: () => void
    const started = new Promise<void>(resolve => (promptStarted = resolve))
    const handler = vi.fn(async () => {
      promptStarted()
      return await new Promise<ElicitResult>(resolve => {
        releasePrompt = resolve
      })
    })
    client.setRequestHandler('elicitation/create', handler)

    const callA = client.callTool({ name: 'list_projects', arguments: {} })
    await started
    const callB = client.callTool({ name: 'auth_status', arguments: {} })
    const resB = await callB
    expect(parseErrorResult(resB)).toEqual(errB.toJSON())

    releasePrompt({ action: 'accept', content: { confirm: true } })
    const resA = await callA
    expect(resA.isError).toBeFalsy()
    expect(resA.structuredContent).toEqual(OUTPUTS.list_projects)
    expect(handler).toHaveBeenCalledTimes(1)
    expect(runtime.signIn).toHaveBeenCalledTimes(1)
    await close()
  })

  test('prompts at most once for concurrent AUTH_EXPIRED calls on 2026-07-28', async () => {
    const runtime = signInRuntime()
    const errA = expiredError('Expired A.')
    const errB = expiredError('Expired B.')
    runtime.account.listProjects.mockRejectedValueOnce(errA)
    runtime.authStatus.mockRejectedValueOnce(errB)
    const { client, close } = await connectServed(runtime, {
      versionNegotiation: { mode: { pin: '2026-07-28' } },
      capabilities: { elicitation: { form: {} } },
    })

    let releasePrompt!: (result: ElicitResult) => void
    let promptStarted!: () => void
    const started = new Promise<void>(resolve => (promptStarted = resolve))
    const handler = vi.fn(async () => {
      promptStarted()
      return await new Promise<ElicitResult>(resolve => {
        releasePrompt = resolve
      })
    })
    client.setRequestHandler('elicitation/create', handler)

    const callA = client.callTool({ name: 'list_projects', arguments: {} })
    await started
    const callB = client.callTool({ name: 'auth_status', arguments: {} })
    const resB = await callB
    expect(parseErrorResult(resB)).toEqual(errB.toJSON())

    releasePrompt({ action: 'accept', content: { confirm: true } })
    const resA = await callA
    expect(resA.isError).toBeFalsy()
    expect(resA.structuredContent).toEqual(OUTPUTS.list_projects)
    expect(handler).toHaveBeenCalledTimes(1)
    expect(runtime.signIn).toHaveBeenCalledTimes(1)
    await close()
  })

  test('gives each new MCP session its own once-per-session elicitation budget', async () => {
    const runtime = signInRuntime()
    runtime.authStatus.mockRejectedValueOnce(expiredError()).mockRejectedValueOnce(expiredError())

    for (let session = 0; session < 2; session += 1) {
      const server = createMcpServer(runtime)
      const client = new Client(
        { name: `session-${session}`, version: '1.0.0' },
        { supportedProtocolVersions: ['2025-11-25'], capabilities: { elicitation: { form: {} } } }
      )
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

      const handler = vi.fn(async (): Promise<ElicitResult> => ({ action: 'decline' }))
      client.setRequestHandler('elicitation/create', handler)

      const result = await client.callTool({ name: 'auth_status', arguments: {} })
      expect(result.isError).toBe(true)
      expect(handler).toHaveBeenCalledTimes(1)
      await client.close()
      await server.close()
    }
  })

  test.each(PROTOCOL_CASES)(
    'never auto-retries a non-read-only tool after elicited sign-in ($label)',
    async ({ clientOptions }) => {
      const runtime = signInRuntime()
      runtime.projects.createProject.mockRejectedValueOnce(expiredError())
      const { client, close } = await connectServed(runtime, clientOptions({ elicitation: { form: {} } }))

      client.setRequestHandler('elicitation/create', async () => ({ action: 'accept', content: { confirm: true } }))

      const result = await client.callTool({ name: 'create_project', arguments: { name: 'Manuscript' } })
      expect(parseErrorResult(result)).toEqual({
        code: 'AUTH_EXPIRED',
        message:
          'Signed in to Overleaf. This call was not run automatically because it can change state; call it again to proceed.',
        retryable: true,
        details: { reason: 'sign_in_completed' },
      })
      expect(runtime.signIn).toHaveBeenCalledTimes(1)
      expect(runtime.projects.createProject).toHaveBeenCalledTimes(1)
      await close()
    }
  )

  test('never auto-retries a destructive write tool (write_file) after elicited sign-in', async () => {
    const runtime = signInRuntime()
    runtime.documents.writeFile.mockRejectedValueOnce(expiredError())
    const { client, close } = await connectServed(runtime, {
      supportedProtocolVersions: ['2025-11-25'],
      capabilities: { elicitation: { form: {} } },
    })

    client.setRequestHandler('elicitation/create', async () => ({ action: 'accept', content: { confirm: true } }))

    const result = await client.callTool({
      name: 'write_file',
      arguments: {
        projectId: 'p1',
        filePath: 'main.tex',
        revision: 'rev1',
        content: 'hello',
        writeMode: 'untracked',
      },
    })
    expect(parseErrorResult(result)).toEqual({
      code: 'AUTH_EXPIRED',
      message:
        'Signed in to Overleaf. This call was not run automatically because it can change state; call it again to proceed.',
      retryable: true,
      details: { reason: 'sign_in_completed' },
    })
    expect(runtime.signIn).toHaveBeenCalledTimes(1)
    expect(runtime.documents.writeFile).toHaveBeenCalledTimes(1)
    await close()
  })

  test.each(PROTOCOL_CASES)(
    'returns sign_in_in_progress with deadline when signIn answers waiting ($label)',
    async ({ clientOptions }) => {
      const deadline = '2026-12-05T01:00:00.000Z'
      const runtime = signInRuntime({
        signIn: async () => ({ status: 'waiting', deadline }),
      })
      runtime.account.listProjects.mockRejectedValueOnce(expiredError())
      const { client, close } = await connectServed(runtime, clientOptions({ elicitation: { form: {} } }))

      client.setRequestHandler('elicitation/create', async () => ({ action: 'accept', content: { confirm: true } }))

      const result = await client.callTool({ name: 'list_projects', arguments: {} })
      expect(parseErrorResult(result)).toEqual({
        code: 'AUTH_EXPIRED',
        message:
          'The Overleaf sign-in window is open. Ask the user to finish signing in, then call sign_in or try again.',
        retryable: false,
        details: { reason: 'sign_in_in_progress', deadline },
      })
      expect(runtime.account.listProjects).toHaveBeenCalledTimes(1)
      await close()
    }
  )

  test('omits sign_in from the waiting message when OVERLEAF_TOOLSETS hides the account toolset', async () => {
    const deadline = '2026-12-05T01:00:00.000Z'
    const runtime = signInRuntime({
      signIn: async () => ({ status: 'waiting', deadline }),
    })
    runtime.entities.getProjectTree.mockRejectedValueOnce(expiredError())
    const { client, close } = await connectServed(
      runtime,
      { supportedProtocolVersions: ['2025-11-25'], capabilities: { elicitation: { form: {} } } },
      { toolsets: ['files'] }
    )

    client.setRequestHandler('elicitation/create', async () => ({ action: 'accept', content: { confirm: true } }))

    const result = await client.callTool({ name: 'get_project_tree', arguments: { projectId: 'p1' } })
    const parsed = parseErrorResult(result)
    expect(parsed).toEqual({
      code: 'AUTH_EXPIRED',
      message: 'The Overleaf sign-in window is open. Ask the user to finish signing in, then try again.',
      retryable: false,
      details: { reason: 'sign_in_in_progress', deadline },
    })
    expect(parsed.message).not.toContain('sign_in')
    await close()
  })

  test('points a failed sign-in at login when OVERLEAF_TOOLSETS hides sign_in', async () => {
    const signInError = new McpError(
      'AUTH_EXPIRED',
      'Chrome closed before Overleaf login completed. Ask the user before calling sign_in again.',
      { details: { reason: 'browser_closed' } }
    )
    const runtime = signInRuntime({
      signIn: async () => {
        throw signInError
      },
    })
    runtime.entities.getProjectTree.mockRejectedValueOnce(expiredError())
    const { client, close } = await connectServed(
      runtime,
      { supportedProtocolVersions: ['2025-11-25'], capabilities: { elicitation: { form: {} } } },
      { toolsets: ['files'] }
    )

    client.setRequestHandler('elicitation/create', async () => ({ action: 'accept', content: { confirm: true } }))

    const result = await client.callTool({ name: 'get_project_tree', arguments: { projectId: 'p1' } })
    const parsed = parseErrorResult(result)
    expect(parsed).toEqual({
      code: 'AUTH_EXPIRED',
      message:
        'Chrome closed before Overleaf login completed. Ask the user before trying again, or ask them to run `npx overleaf-web-mcp login`.',
      retryable: false,
      details: { reason: 'browser_closed' },
    })
    expect(parsed.message).not.toContain('sign_in')
    await close()
  })

  test.each(PROTOCOL_CASES)(
    'returns the signIn error JSON when runtime.signIn throws ($label)',
    async ({ clientOptions }) => {
      const signInError = new McpError('NOT_FOUND', 'No desktop display was found.', {
        details: { reason: 'no_display' },
      })
      const runtime = signInRuntime({
        signIn: async () => {
          throw signInError
        },
      })
      runtime.authStatus.mockRejectedValueOnce(expiredError())
      const { client, close } = await connectServed(runtime, clientOptions({ elicitation: { form: {} } }))

      client.setRequestHandler('elicitation/create', async () => ({ action: 'accept', content: { confirm: true } }))

      const result = await client.callTool({ name: 'auth_status', arguments: {} })
      expect(parseErrorResult(result)).toEqual(signInError.toJSON())
      expect(runtime.authStatus).toHaveBeenCalledTimes(1)
      await close()
    }
  )

  test.each(PROTOCOL_CASES)(
    'does not elicit when OVERLEAF_ALLOWED_EFFECTS omits sign-in ($label)',
    async ({ clientOptions }) => {
      const policy = await AccessPolicy.create({ allowedEffects: ['overleaf-read'] })
      const runtime = signInRuntime({ policy })
      const err = expiredError()
      runtime.authStatus.mockRejectedValueOnce(err)
      const { client, close } = await connectServed(runtime, clientOptions({ elicitation: { form: {} } }))

      const handler = vi.fn(async (): Promise<ElicitResult> => ({ action: 'accept', content: { confirm: true } }))
      client.setRequestHandler('elicitation/create', handler)

      const result = await client.callTool({ name: 'auth_status', arguments: {} })
      expect(parseErrorResult(result)).toEqual(err.toJSON())
      expect(handler).not.toHaveBeenCalled()
      expect(runtime.signIn).not.toHaveBeenCalled()
      await close()
    }
  )

  test.each(PROTOCOL_CASES)(
    'does not elicit for a runtime without SignInCapable ($label)',
    async ({ clientOptions }) => {
      const runtime = fakeServiceRuntime()
      const err = expiredError()
      runtime.authStatus.mockRejectedValueOnce(err)
      const { client, close } = await connectServed(runtime, clientOptions({ elicitation: { form: {} } }))

      const handler = vi.fn(async (): Promise<ElicitResult> => ({ action: 'accept', content: { confirm: true } }))
      client.setRequestHandler('elicitation/create', handler)

      const result = await client.callTool({ name: 'auth_status', arguments: {} })
      expect(parseErrorResult(result)).toEqual(err.toJSON())
      expect(handler).not.toHaveBeenCalled()
      await close()
    }
  )

  test('does not elicit when AUTH_EXPIRED reports sign_in_in_progress', async () => {
    const runtime = signInRuntime()
    const inProgress = expiredError('Sign-in already open.', { reason: 'sign_in_in_progress' })
    runtime.authStatus.mockRejectedValueOnce(inProgress)
    const { client, close } = await connectServed(runtime, {
      supportedProtocolVersions: ['2025-11-25'],
      capabilities: { elicitation: { form: {} } },
    })

    const handler = vi.fn(async (): Promise<ElicitResult> => ({ action: 'accept', content: { confirm: true } }))
    client.setRequestHandler('elicitation/create', handler)

    const result = await client.callTool({ name: 'auth_status', arguments: {} })
    expect(parseErrorResult(result)).toEqual(inProgress.toJSON())
    expect(handler).not.toHaveBeenCalled()
    expect(runtime.signIn).not.toHaveBeenCalled()
    await close()
  })

  test.each([
    ['projectId', { projectId: 'p1' }],
    ['applied', { applied: ['compiler'], failed: 'imageName' }],
    ['created', { created: true }],
    ['outcome', { outcome: 'unknown' }],
  ])('does not elicit on partial-mutation AUTH_EXPIRED carrying details.%s', async (_key, details) => {
    const runtime = signInRuntime()
    const partial = expiredError('Session expired after partial write.', details)
    runtime.projects.updateProjectSettings.mockRejectedValueOnce(partial)
    const { client, close } = await connectServed(runtime, {
      supportedProtocolVersions: ['2025-11-25'],
      capabilities: { elicitation: { form: {} } },
    })

    const handler = vi.fn(async (): Promise<ElicitResult> => ({ action: 'accept', content: { confirm: true } }))
    client.setRequestHandler('elicitation/create', handler)

    const result = await client.callTool({
      name: 'update_project_settings',
      arguments: { projectId: 'p1', compiler: 'xelatex' },
    })
    expect(parseErrorResult(result)).toEqual(partial.toJSON())
    expect(handler).not.toHaveBeenCalled()
    expect(runtime.signIn).not.toHaveBeenCalled()
    await close()
  })

  test('does not elicit when the sign_in tool itself fails with AUTH_EXPIRED', async () => {
    const signInError = expiredError('Chrome closed before Overleaf login completed.')
    const runtime = signInRuntime({
      signIn: async () => {
        throw signInError
      },
    })
    const { client, close } = await connectServed(runtime, {
      supportedProtocolVersions: ['2025-11-25'],
      capabilities: { elicitation: { form: {} } },
    })

    const handler = vi.fn(async (): Promise<ElicitResult> => ({ action: 'accept', content: { confirm: true } }))
    client.setRequestHandler('elicitation/create', handler)

    const result = await client.callTool({ name: 'sign_in', arguments: {} })
    expect(parseErrorResult(result)).toEqual(signInError.toJSON())
    expect(handler).not.toHaveBeenCalled()
    expect(runtime.signIn).toHaveBeenCalledTimes(1)
    await close()
  })

  test('does not elicit on non-AUTH_EXPIRED errors and preserves the session budget for a later AUTH_EXPIRED', async () => {
    const runtime = signInRuntime()
    const denied = new McpError('PERMISSION_DENIED', 'Forbidden.')
    runtime.account.listProjects.mockRejectedValueOnce(denied).mockRejectedValueOnce(expiredError())
    const { client, close } = await connectServed(runtime, {
      supportedProtocolVersions: ['2025-11-25'],
      capabilities: { elicitation: { form: {} } },
    })

    const handler = vi.fn(async (): Promise<ElicitResult> => ({ action: 'accept', content: { confirm: true } }))
    client.setRequestHandler('elicitation/create', handler)

    const first = await client.callTool({ name: 'list_projects', arguments: {} })
    expect(parseErrorResult(first)).toEqual(denied.toJSON())
    expect(handler).not.toHaveBeenCalled()

    const second = await client.callTool({ name: 'list_projects', arguments: {} })
    expect(second.isError).toBeFalsy()
    expect(second.structuredContent).toEqual(OUTPUTS.list_projects)
    expect(handler).toHaveBeenCalledTimes(1)
    expect(runtime.signIn).toHaveBeenCalledTimes(1)
    await close()
  })

  test('forwards progress notifications during elicited signIn on 2025-11-25', async () => {
    const runtime = signInRuntime({
      signIn: async onProgress => {
        await onProgress?.(5000, 40000, 'Waiting for sign-in')
        await onProgress?.(10000, 40000, 'Still waiting')
        return SIGNED_IN
      },
    })
    runtime.account.listProjects.mockRejectedValueOnce(expiredError())
    const { client, close } = await connectServed(runtime, {
      supportedProtocolVersions: ['2025-11-25'],
      capabilities: { elicitation: { form: {} } },
    })

    client.setRequestHandler('elicitation/create', async () => ({ action: 'accept', content: { confirm: true } }))

    const updates: Array<{ progress: number; total?: number | undefined; message?: string | undefined }> = []
    const result = await client.callTool(
      { name: 'list_projects', arguments: {} },
      {
        onprogress: update => updates.push({ progress: update.progress, total: update.total, message: update.message }),
      }
    )
    expect(result.isError).toBeFalsy()
    expect(updates).toEqual([
      { progress: 5000, total: 40000, message: 'Waiting for sign-in' },
      { progress: 10000, total: 40000, message: 'Still waiting' },
    ])
    await close()
  })

  test.each(PROTOCOL_CASES)(
    'keeps progress increasing from elicited sign-in into the re-run read ($label)',
    async ({ clientOptions }) => {
      const runtime = signInRuntime({
        signIn: async onProgress => {
          await onProgress?.(5000, 40000, 'Waiting for sign-in')
          await onProgress?.(10000, 40000, 'Still waiting')
          return SIGNED_IN
        },
      })
      runtime.sync.planSync
        .mockRejectedValueOnce(expiredError())
        .mockImplementationOnce(
          async (_projectId: string, _folder: string, options?: { onProgress?: ProgressReporter }) => {
            await options?.onProgress?.(1, 2, 'Read 1 of 2 documents')
            await options?.onProgress?.(2, 2, 'Read 2 of 2 documents')
            return OUTPUTS.plan_sync
          }
        )
      const { client, close } = await connectServed(runtime, clientOptions({ elicitation: { form: {} } }))

      client.setRequestHandler('elicitation/create', async () => ({ action: 'accept', content: { confirm: true } }))

      const updates: Array<{ progress: number; total?: number | undefined }> = []
      const result = await client.callTool(
        { name: 'plan_sync', arguments: { projectId: 'p1', localFolderPath: '/tmp/paper' } },
        {
          onprogress: update => {
            // On 2026-07-28 the client reports its own input round with no total; only the server's count here.
            if (update.total !== undefined) updates.push({ progress: update.progress, total: update.total })
          },
        }
      )
      expect(result.isError).toBeFalsy()
      expect(updates).toEqual([
        { progress: 5000, total: 40000 },
        { progress: 10000, total: 40000 },
        { progress: 10001, total: 10002 },
        { progress: 10002, total: 10002 },
      ])
      for (let index = 1; index < updates.length; index += 1) {
        expect(updates[index]!.progress).toBeGreaterThanOrEqual(updates[index - 1]!.progress)
      }
      await close()
    }
  )

  test('guards 2026-07-28 requestState against forged tokens, tool mismatches, and replays', async () => {
    const invalidRequestState = {
      code: 'INVALID_ARGUMENT',
      message: 'Invalid or expired requestState.',
      retryable: false,
      details: { reason: 'invalid_request_state' },
    }
    const runtime = signInRuntime()
    const err = expiredError()
    runtime.account.listProjects.mockRejectedValueOnce(err)
    const { client, close } = await connectServed(runtime, {
      versionNegotiation: { mode: { pin: '2026-07-28' } },
      capabilities: { elicitation: { form: {} } },
    })

    // Round 1 in manual MRTR mode to inspect the raw input_required payload and requestState nonce.
    const round1 = (await client.callTool(
      { name: 'list_projects', arguments: {} },
      { allowInputRequired: true }
    )) as unknown as {
      resultType?: string
      requestState?: string
      inputRequests?: Record<string, { method: string; params: Record<string, unknown> }>
    }
    expect(round1.resultType).toBe('input_required')
    expect(typeof round1.requestState).toBe('string')
    expect(round1.requestState!.length).toBeGreaterThan(0)
    expect(round1.inputRequests?.[SIGN_IN_ELICITATION_KEY]).toMatchObject({
      method: 'elicitation/create',
      params: {
        mode: 'form',
        message: SIGN_IN_ELICITATION_MESSAGE,
        requestedSchema: SIGN_IN_ELICITATION_SCHEMA,
      },
    })
    expect(runtime.account.listProjects).toHaveBeenCalledTimes(1)

    // 1. Forged requestState (and empty string) must be rejected without calling signIn or execute.
    for (const badState of ['forged-token', '']) {
      const forged = await client.callTool({
        name: 'list_projects',
        arguments: {},
        requestState: badState,
        inputResponses: { [SIGN_IN_ELICITATION_KEY]: { action: 'accept', content: { confirm: true } } },
      } as never)
      expect(parseErrorResult(forged)).toEqual(invalidRequestState)
    }
    expect(runtime.signIn).not.toHaveBeenCalled()
    expect(runtime.account.listProjects).toHaveBeenCalledTimes(1)

    // 2. Mismatched toolName using list_projects's token must be rejected without executing or clobbering pending state.
    const mismatchedTool = await client.callTool({
      name: 'auth_status',
      arguments: {},
      requestState: round1.requestState,
      inputResponses: { [SIGN_IN_ELICITATION_KEY]: { action: 'accept', content: { confirm: true } } },
    } as never)
    expect(parseErrorResult(mismatchedTool)).toEqual(invalidRequestState)
    expect(runtime.signIn).not.toHaveBeenCalled()
    expect(runtime.authStatus).not.toHaveBeenCalled()

    // 3. Legitimate Round 2 with the matching token and toolName triggers signIn and succeeds.
    const progress: number[] = []
    runtime.signIn.mockImplementationOnce(async onProgress => {
      await onProgress?.(1, 2, 'Waiting')
      return SIGNED_IN
    })
    const completed = await client.callTool(
      {
        name: 'list_projects',
        arguments: {},
        requestState: round1.requestState,
        inputResponses: { [SIGN_IN_ELICITATION_KEY]: { action: 'accept', content: { confirm: true } } },
      } as never,
      { onprogress: update => progress.push(update.progress) }
    )
    expect(completed.isError).toBeFalsy()
    expect(completed.structuredContent).toEqual(OUTPUTS.list_projects)
    expect(runtime.signIn).toHaveBeenCalledTimes(1)
    expect(runtime.account.listProjects).toHaveBeenCalledTimes(2)
    expect(progress).toEqual([1])

    // 4. Replaying the already-consumed token must be rejected without calling signIn or re-executing the tool.
    const replayed = await client.callTool({
      name: 'list_projects',
      arguments: {},
      requestState: round1.requestState,
      inputResponses: { [SIGN_IN_ELICITATION_KEY]: { action: 'accept', content: { confirm: true } } },
    } as never)
    expect(parseErrorResult(replayed)).toEqual(invalidRequestState)
    expect(runtime.signIn).toHaveBeenCalledTimes(1)
    expect(runtime.account.listProjects).toHaveBeenCalledTimes(2)

    await close()
  })

  test('rejects replayed 2026-07-28 Round 2 write_file continuation after SessionRuntime sign-in without executing the write', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'overleaf-elicitation-write-replay-'))
    const cfg = readConfig({
      OVERLEAF_COOKIE_JAR_FILE: join(directory, 'cookies.txt'),
      OVERLEAF_BROWSER_PROFILE_DIR: join(directory, 'profile'),
    })

    let signedIn = false
    const workingRuntime = fakeServiceRuntime()
    const login = vi.fn(async () => {
      signedIn = true
    })
    const session = await SessionRuntime.start(cfg, {
      createRuntime: async () => {
        if (!signedIn) throw expiredError()
        return workingRuntime
      },
      sessionFileStamp: async () => (signedIn ? 2 : 1),
      probe: async () => {
        if (!signedIn) throw expiredError()
      },
      login,
      signInOffered: true,
      signInWaitMs: 1_000,
    })

    const { client, close } = await connectServed(session, {
      versionNegotiation: { mode: { pin: '2026-07-28' } },
      capabilities: { elicitation: { form: {} } },
    })

    const writeArgs = {
      projectId: 'p1',
      filePath: 'main.tex',
      revision: 'rev1',
      content: 'updated text',
      writeMode: 'untracked',
    }

    // Round 1: signed-out write_file returns input_required with requestState token.
    const round1 = (await client.callTool(
      { name: 'write_file', arguments: writeArgs },
      { allowInputRequired: true }
    )) as unknown as { resultType?: string; requestState?: string }
    expect(round1.resultType).toBe('input_required')
    expect(typeof round1.requestState).toBe('string')
    expect(workingRuntime.documents.writeFile).not.toHaveBeenCalled()

    // Round 2: accepting elicitation signs in (SessionRuntime is now signed in) without executing write_file.
    const round2 = await client.callTool({
      name: 'write_file',
      arguments: writeArgs,
      requestState: round1.requestState,
      inputResponses: { [SIGN_IN_ELICITATION_KEY]: { action: 'accept', content: { confirm: true } } },
    } as never)
    expect(parseErrorResult(round2)).toEqual({
      code: 'AUTH_EXPIRED',
      message:
        'Signed in to Overleaf. This call was not run automatically because it can change state; call it again to proceed.',
      retryable: true,
      details: { reason: 'sign_in_completed' },
    })
    expect(login).toHaveBeenCalledTimes(1)
    expect(workingRuntime.documents.writeFile).not.toHaveBeenCalled()

    // Round 3: replaying the exact Round 2 frame while signed in must be rejected and NEVER execute the write.
    const replay = await client.callTool({
      name: 'write_file',
      arguments: writeArgs,
      requestState: round1.requestState,
      inputResponses: { [SIGN_IN_ELICITATION_KEY]: { action: 'accept', content: { confirm: true } } },
    } as never)
    expect(parseErrorResult(replay)).toEqual({
      code: 'INVALID_ARGUMENT',
      message: 'Invalid or expired requestState.',
      retryable: false,
      details: { reason: 'invalid_request_state' },
    })
    expect(login).toHaveBeenCalledTimes(1)
    expect(workingRuntime.documents.writeFile).not.toHaveBeenCalled()

    // Round 4: a fresh top-level write_file call (no requestState or inputResponses) succeeds normally.
    const fresh = await client.callTool({ name: 'write_file', arguments: writeArgs })
    expect(fresh.isError).toBeFalsy()
    expect(fresh.structuredContent).toEqual(OUTPUTS.write_file)
    expect(workingRuntime.documents.writeFile).toHaveBeenCalledTimes(1)

    await close()
    await session.close()
  })

  test('rejects concurrent duplicate Round 2 create_project continuation without executing the write', async () => {
    const runtime = signInRuntime({
      signIn: async () => {
        await new Promise(resolve => setTimeout(resolve, 15))
        return SIGNED_IN
      },
    })
    runtime.projects.createProject.mockRejectedValueOnce(expiredError())
    const { client, close } = await connectServed(runtime, {
      versionNegotiation: { mode: { pin: '2026-07-28' } },
      capabilities: { elicitation: { form: {} } },
    })

    const round1 = (await client.callTool(
      { name: 'create_project', arguments: { name: 'Manuscript' } },
      { allowInputRequired: true }
    )) as unknown as { resultType?: string; requestState?: string }
    expect(round1.resultType).toBe('input_required')
    expect(runtime.projects.createProject).toHaveBeenCalledTimes(1)

    const round2Payload = {
      name: 'create_project',
      arguments: { name: 'Manuscript' },
      requestState: round1.requestState,
      inputResponses: { [SIGN_IN_ELICITATION_KEY]: { action: 'accept', content: { confirm: true } } },
    } as never

    const [first, duplicate] = await Promise.all([client.callTool(round2Payload), client.callTool(round2Payload)])
    const parsed = [parseErrorResult(first), parseErrorResult(duplicate)]
    expect(parsed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'AUTH_EXPIRED', details: { reason: 'sign_in_completed' } }),
        expect.objectContaining({ code: 'INVALID_ARGUMENT', details: { reason: 'invalid_request_state' } }),
      ])
    )
    expect(runtime.signIn).toHaveBeenCalledTimes(1)
    expect(runtime.projects.createProject).toHaveBeenCalledTimes(1)

    await close()
  })

  test('rejects forged requestState, cross-tool requestState, and inputResponses without requestState while signed in', async () => {
    const invalidRequestState = {
      code: 'INVALID_ARGUMENT',
      message: 'Invalid or expired requestState.',
      retryable: false,
      details: { reason: 'invalid_request_state' },
    }
    const runtime = signInRuntime()
    const { client, close } = await connectServed(runtime, {
      versionNegotiation: { mode: { pin: '2026-07-28' } },
      capabilities: { elicitation: { form: {} } },
    })

    // 1. Forged requestState while signed in (with and without inputResponses, plus empty string).
    for (const payload of [
      {
        name: 'create_project',
        arguments: { name: 'Should Not Exist' },
        requestState: 'totally-forged-token',
        inputResponses: { [SIGN_IN_ELICITATION_KEY]: { action: 'accept', content: { confirm: true } } },
      },
      {
        name: 'create_project',
        arguments: { name: 'Should Not Exist' },
        requestState: 'totally-forged-token',
      },
      {
        name: 'create_project',
        arguments: { name: 'Should Not Exist' },
        requestState: '',
      },
    ]) {
      const result = await client.callTool(payload)
      expect(parseErrorResult(result)).toEqual(invalidRequestState)
    }
    expect(runtime.projects.createProject).not.toHaveBeenCalled()

    // 2. inputResponses sent without requestState while signed in (populated, empty, and SDK-dropped wrapped shape).
    for (const inputResponses of [
      { [SIGN_IN_ELICITATION_KEY]: { action: 'accept', content: { confirm: true } } },
      {},
      {
        [SIGN_IN_ELICITATION_KEY]: {
          method: 'elicitation/create',
          result: { action: 'accept', content: { confirm: true } },
        },
      },
    ]) {
      const result = await client.callTool({
        name: 'create_project',
        arguments: { name: 'Should Not Exist' },
        inputResponses,
      } as never)
      expect(parseErrorResult(result)).toEqual(invalidRequestState)
    }
    expect(runtime.projects.createProject).not.toHaveBeenCalled()

    // 3. Cross-tool requestState while another tool (create_project) would succeed: rejected, and pending stays intact.
    runtime.account.listProjects.mockRejectedValueOnce(expiredError())
    const round1 = (await client.callTool(
      { name: 'list_projects', arguments: {} },
      { allowInputRequired: true }
    )) as unknown as { resultType?: string; requestState?: string }
    expect(round1.resultType).toBe('input_required')

    const crossTool = await client.callTool({
      name: 'create_project',
      arguments: { name: 'Should Not Exist' },
      requestState: round1.requestState,
      inputResponses: { [SIGN_IN_ELICITATION_KEY]: { action: 'accept', content: { confirm: true } } },
    } as never)
    expect(parseErrorResult(crossTool)).toEqual(invalidRequestState)
    expect(runtime.projects.createProject).not.toHaveBeenCalled()
    expect(runtime.signIn).not.toHaveBeenCalled()

    // Original tool's legitimate continuation still succeeds because cross-tool attempt did not clobber pending.
    const round2 = await client.callTool({
      name: 'list_projects',
      arguments: {},
      requestState: round1.requestState,
      inputResponses: { [SIGN_IN_ELICITATION_KEY]: { action: 'accept', content: { confirm: true } } },
    } as never)
    expect(round2.isError).toBeFalsy()
    expect(round2.structuredContent).toEqual(OUTPUTS.list_projects)
    expect(runtime.signIn).toHaveBeenCalledTimes(1)

    // Fresh top-level create_project without requestState/inputResponses succeeds normally.
    const fresh = await client.callTool({ name: 'create_project', arguments: { name: 'Legit Manuscript' } })
    expect(fresh.isError).toBeFalsy()
    expect(fresh.structuredContent).toEqual(OUTPUTS.create_project)
    expect(runtime.projects.createProject).toHaveBeenCalledTimes(1)

    await close()
  })

  test('treats missing or non-elicit 2026-07-28 inputResponses as unconfirmed and returns original AUTH_EXPIRED', async () => {
    const runtime = signInRuntime()
    const coordinator = createSignInElicitation(runtime, { offersSignInTool: true })
    const err = expiredError('Original error.')
    const modernExtra = {
      mcpReq: {
        envelope: { [CLIENT_CAPABILITIES_META_KEY]: { elicitation: { form: {} } } },
      },
    }

    const round1 = (await coordinator.onError(
      'list_projects',
      true,
      err,
      modernExtra,
      async () => OUTPUTS.list_projects,
      undefined
    )) as { resultType?: string; requestState?: string }
    expect(round1.resultType).toBe('input_required')

    const round2 = await coordinator.resume(
      'list_projects',
      true,
      {
        mcpReq: {
          envelope: modernExtra.mcpReq.envelope,
          requestState: () => round1.requestState as never,
          inputResponses: { [SIGN_IN_ELICITATION_KEY]: { action: 'accept', content: {} } },
        },
      },
      async () => OUTPUTS.list_projects,
      undefined
    )
    expect(parseErrorResult(round2 as Record<string, unknown>)).toEqual(err.toJSON())
    expect(runtime.signIn).not.toHaveBeenCalled()
  })

  test('passes signal and relatedRequestId to 2025-era elicitInput and isolates modern envelope capabilities', async () => {
    const runtime = signInRuntime()
    const err = expiredError('No session.')
    const controller = new AbortController()
    const elicitInput = vi.fn(async (): Promise<ElicitResult> => ({ action: 'decline' }))

    // When a 2026-07-28 envelope lacks clientCapabilities, do NOT fall back to 2025-era getClientCapabilities().
    const coordinator = createSignInElicitation(runtime, {
      getClientCapabilities: () => ({ elicitation: { form: {} } }),
    })
    const modernWithoutCaps = await coordinator.onError(
      'list_projects',
      true,
      err,
      { mcpReq: { envelope: {} } },
      async () => OUTPUTS.list_projects,
      undefined
    )
    expect(parseErrorResult(modernWithoutCaps as Record<string, unknown>)).toEqual(err.toJSON())

    // Without elicitInput on 2025-era, returns original error without burning the session budget.
    const noHook = await coordinator.onError(
      'list_projects',
      true,
      err,
      { mcpReq: {} },
      async () => OUTPUTS.list_projects,
      undefined
    )
    expect(parseErrorResult(noHook as Record<string, unknown>)).toEqual(err.toJSON())

    // With elicitInput on 2025-era, forwards signal and relatedRequestId cleanly.
    const declined = await coordinator.onError(
      'list_projects',
      true,
      err,
      { mcpReq: { id: 42, signal: controller.signal, elicitInput } },
      async () => OUTPUTS.list_projects,
      undefined
    )
    expect(parseErrorResult(declined as Record<string, unknown>)).toEqual(err.toJSON())
    expect(elicitInput).toHaveBeenCalledWith(
      {
        mode: 'form',
        message: SIGN_IN_ELICITATION_MESSAGE,
        requestedSchema: SIGN_IN_ELICITATION_SCHEMA,
      },
      { signal: controller.signal, relatedRequestId: 42, timeout: SIGN_IN_ELICITATION_TIMEOUT_MS }
    )
  })

  test.each(PROTOCOL_CASES)(
    'integrates with real SessionRuntime from signed-out to signed-in without a restart ($label)',
    async ({ clientOptions }) => {
      const directory = await mkdtemp(join(tmpdir(), 'overleaf-elicitation-session-'))
      const cfg = readConfig({
        OVERLEAF_COOKIE_JAR_FILE: join(directory, 'cookies.txt'),
        OVERLEAF_BROWSER_PROFILE_DIR: join(directory, 'profile'),
      })

      let signedIn = false
      const workingRuntime = fakeServiceRuntime()
      const login = vi.fn(async () => {
        signedIn = true
      })
      const createRuntime = vi.fn(async () => {
        if (!signedIn) throw expiredError()
        return workingRuntime
      })
      const session = await SessionRuntime.start(cfg, {
        createRuntime,
        sessionFileStamp: async () => (signedIn ? 2 : 1),
        probe: async () => {
          if (!signedIn) throw expiredError()
        },
        login,
        signInOffered: true,
        signInWaitMs: 1_000,
      })

      const { client, close } = await connectServed(session, clientOptions({ elicitation: { form: {} } }))
      const prompts = vi.fn(async (): Promise<ElicitResult> => ({ action: 'accept', content: { confirm: true } }))
      client.setRequestHandler('elicitation/create', prompts)

      const result = await client.callTool({ name: 'list_projects', arguments: {} })
      expect(result.isError).toBeFalsy()
      expect(result.structuredContent).toEqual(OUTPUTS.list_projects)
      expect(prompts).toHaveBeenCalledTimes(1)
      expect(login).toHaveBeenCalledTimes(1)
      expect(workingRuntime.account.listProjects).toHaveBeenCalledTimes(1)

      await close()
      await session.close()
    }
  )
})
