import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, test, vi } from 'vitest'

import { captureBrowserSession, type BrowserProcess, type CdpTransport } from '../../src/auth/browser-login.js'
import { McpError } from '../../src/core/errors.js'

describe('browser-assisted login', () => {
  test('captures only target-origin cookies after the authenticated project page loads', async () => {
    const profileDir = await mkdtemp(join(tmpdir(), 'overleaf-browser-profile-'))
    const calls: string[] = []
    const closeCdp = vi.fn()
    const cdp: CdpTransport = {
      closed: false,
      async send<T>(method: string): Promise<T> {
        calls.push(method)
        if (method === 'Target.getTargets') {
          return { targetInfos: [{ targetId: 'page-1', type: 'page' }] } as T
        }
        if (method === 'Target.attachToTarget') return { sessionId: 'session-1' } as T
        if (method === 'Runtime.evaluate') {
          return {
            result: {
              value: {
                origin: 'https://www.overleaf.test',
                pathname: '/project',
                csrfToken: 'csrf',
              },
            },
          } as T
        }
        if (method === 'Storage.getCookies') {
          return {
            cookies: [
              {
                name: 'overleaf_session2',
                value: 'secret-session',
                domain: '.overleaf.test',
                path: '/',
                secure: true,
                httpOnly: true,
                expires: 2_147_483_647,
              },
              {
                name: 'unrelated',
                value: 'ignore-me',
                domain: '.example.test',
                path: '/',
                secure: true,
                httpOnly: false,
                expires: -1,
              },
            ],
          } as T
        }
        return {} as T
      },
      close: closeCdp,
    }
    let killed = false
    const process: BrowserProcess = {
      exitCode: null,
      kill: () => {
        killed = true
        return true
      },
    }

    const result = await captureBrowserSession(
      {
        baseUrl: 'https://www.overleaf.test',
        browserProfileDir: profileDir,
        timeoutMs: 5_000,
      },
      {
        findChrome: async () => '/opt/chrome',
        browserEnvironment: async () => ({}),
        spawnChrome: () => process,
        connectCdp: async () => cdp,
        sleep: async () => undefined,
      }
    )

    expect(await result.jar.getCookieString('https://www.overleaf.test/project')).toContain(
      'overleaf_session2=secret-session'
    )
    expect(await result.jar.getCookieString('https://example.test/')).not.toContain('unrelated')
    expect(result.cookieCount).toBe(1)
    expect(calls).toContain('Storage.getCookies')
    expect(closeCdp).toHaveBeenCalled()
    expect(killed).toBe(true)
  })

  test('times out without returning a partial session', async () => {
    const profileDir = await mkdtemp(join(tmpdir(), 'overleaf-browser-timeout-'))
    const cdp: CdpTransport = {
      closed: false,
      async send<T>(method: string): Promise<T> {
        if (method === 'Target.getTargets') {
          return { targetInfos: [{ targetId: 'page-1', type: 'page' }] } as T
        }
        if (method === 'Target.attachToTarget') return { sessionId: 'session-1' } as T
        if (method === 'Runtime.evaluate') {
          return {
            result: {
              value: {
                origin: 'https://www.overleaf.test',
                pathname: '/login',
                csrfToken: null,
              },
            },
          } as T
        }
        return {} as T
      },
      close: vi.fn(),
    }
    let now = 0

    await expect(
      captureBrowserSession(
        {
          baseUrl: 'https://www.overleaf.test',
          browserProfileDir: profileDir,
          timeoutMs: 2,
        },
        {
          findChrome: async () => '/opt/chrome',
          browserEnvironment: async () => ({}),
          spawnChrome: () => ({ exitCode: null, kill: () => true }),
          connectCdp: async () => cdp,
          sleep: async () => {
            now += 2
          },
          now: () => now,
        }
      )
    ).rejects.toMatchObject({ code: 'TIMEOUT' })
  })

  test('stops waiting, and closes the window, when its signal aborts', async () => {
    const profileDir = await mkdtemp(join(tmpdir(), 'overleaf-browser-abort-'))
    const close = vi.fn()
    const kill = vi.fn(() => true)
    const cdp: CdpTransport = {
      closed: false,
      async send<T>(method: string): Promise<T> {
        if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 'page-1', type: 'page' }] } as T
        if (method === 'Target.attachToTarget') return { sessionId: 'session-1' } as T
        if (method === 'Runtime.evaluate') {
          return {
            result: { value: { origin: 'https://www.overleaf.test', pathname: '/login', csrfToken: null } },
          } as T
        }
        return {} as T
      },
      close,
    }
    const controller = new AbortController()
    const stopped = new McpError('TIMEOUT', 'The sign-in was stopped.')
    let polls = 0

    await expect(
      captureBrowserSession(
        {
          baseUrl: 'https://www.overleaf.test',
          browserProfileDir: profileDir,
          timeoutMs: 60_000,
          signal: controller.signal,
        },
        {
          findChrome: async () => '/opt/chrome',
          browserEnvironment: async () => ({}),
          spawnChrome: () => ({ exitCode: null, kill }),
          connectCdp: async () => cdp,
          sleep: async () => {
            polls += 1
            if (polls === 2) controller.abort(stopped)
          },
          now: () => 0,
        }
      )
    ).rejects.toBe(stopped)
    expect(close).toHaveBeenCalled()
    expect(kill).toHaveBeenCalled()
  })

  test('opens no window when its signal has already aborted', async () => {
    const profileDir = await mkdtemp(join(tmpdir(), 'overleaf-browser-aborted-'))
    const spawnChrome = vi.fn()
    const controller = new AbortController()
    controller.abort(new McpError('TIMEOUT', 'The sign-in was stopped.'))

    await expect(
      captureBrowserSession(
        {
          baseUrl: 'https://www.overleaf.test',
          browserProfileDir: profileDir,
          timeoutMs: 60_000,
          signal: controller.signal,
        },
        { findChrome: async () => '/opt/chrome', spawnChrome }
      )
    ).rejects.toMatchObject({ code: 'TIMEOUT' })
    expect(spawnChrome).not.toHaveBeenCalled()
  })
  test('starts Chrome with the environment that names the desktop display', async () => {
    const profileDir = await mkdtemp(join(tmpdir(), 'overleaf-browser-display-'))
    const stopped = new McpError('TIMEOUT', 'The sign-in was stopped.')
    const spawnChrome = vi.fn(() => ({ exitCode: null, kill: () => true }))

    await expect(
      captureBrowserSession(
        { baseUrl: 'https://www.overleaf.test', browserProfileDir: profileDir, timeoutMs: 60_000 },
        {
          findChrome: async () => '/opt/chrome',
          browserEnvironment: async () => ({ PATH: '/usr/bin', WAYLAND_DISPLAY: 'wayland-0' }),
          spawnChrome,
          connectCdp: async () => {
            throw stopped
          },
        }
      )
    ).rejects.toBe(stopped)
    expect(spawnChrome).toHaveBeenCalledWith('/opt/chrome', expect.any(Array), {
      PATH: '/usr/bin',
      WAYLAND_DISPLAY: 'wayland-0',
    })
  })

  test('opens no window when no desktop display can be found', async () => {
    const profileDir = await mkdtemp(join(tmpdir(), 'overleaf-browser-no-display-'))
    const spawnChrome = vi.fn()

    await expect(
      captureBrowserSession(
        { baseUrl: 'https://www.overleaf.test', browserProfileDir: profileDir, timeoutMs: 60_000 },
        {
          findChrome: async () => '/opt/chrome',
          browserEnvironment: async () => {
            throw new McpError('NOT_FOUND', 'No desktop display.', { details: { reason: 'no_display' } })
          },
          spawnChrome,
        }
      )
    ).rejects.toMatchObject({ code: 'NOT_FOUND', details: { reason: 'no_display' } })
    expect(spawnChrome).not.toHaveBeenCalled()
  })

  test('reports a Chrome that closes its pipe before answering as TIMEOUT, as before the pipe', async () => {
    const profileDir = await mkdtemp(join(tmpdir(), 'overleaf-browser-closed-'))
    const close = vi.fn()
    const cdp: CdpTransport = {
      closed: true,
      send: async () => {
        throw new McpError('OUTCOME_UNKNOWN', 'Chrome login connection closed.')
      },
      close,
    }

    await expect(
      captureBrowserSession(
        { baseUrl: 'https://www.overleaf.test', browserProfileDir: profileDir, timeoutMs: 60_000 },
        {
          findChrome: async () => '/opt/chrome',
          browserEnvironment: async () => ({}),
          spawnChrome: () => ({ exitCode: 1, kill: () => true }),
          connectCdp: async () => cdp,
        }
      )
    ).rejects.toMatchObject({ code: 'TIMEOUT' })
    expect(close).toHaveBeenCalled()
  })

  test('reports a Chrome started without its pipe as TIMEOUT', async () => {
    const profileDir = await mkdtemp(join(tmpdir(), 'overleaf-browser-nopipe-'))

    await expect(
      captureBrowserSession(
        { baseUrl: 'https://www.overleaf.test', browserProfileDir: profileDir, timeoutMs: 60_000 },
        {
          findChrome: async () => '/opt/chrome',
          browserEnvironment: async () => ({}),
          spawnChrome: () => ({ exitCode: null, kill: () => true }),
        }
      )
    ).rejects.toMatchObject({ code: 'TIMEOUT' })
  })
})
