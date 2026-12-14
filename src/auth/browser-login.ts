import { spawn } from 'node:child_process'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'

import { Cookie, CookieJar } from 'tough-cookie'

import { McpError } from '../core/errors.js'
import { defaultSleep } from '../core/retry.js'
import { CdpClient } from './cdp.js'
import { chromeLaunchArguments, findChromeExecutable } from './chrome.js'
import { chromeEnvironment } from './display.js'

export interface BrowserProcess {
  exitCode: number | null
  kill(signal?: NodeJS.Signals | number): boolean
  /** Descriptors 3 and 4 carry the DevTools pipe. */
  stdio?: ReadonlyArray<Readable | Writable | null | undefined>
}

export interface CdpTransport {
  readonly closed: boolean
  send<T>(method: string, params?: Record<string, unknown>, sessionId?: string, timeoutMs?: number): Promise<T>
  close(): void
}

interface BrowserCookie {
  name: string
  value: string
  domain: string
  path: string
  secure: boolean
  httpOnly: boolean
  expires: number
}

export interface BrowserLoginOptions {
  baseUrl: string
  browserProfileDir: string
  browserPath?: string
  timeoutMs: number
  onStatus?: (message: string) => void
  /** Stops the wait and closes the window; the capture rejects with the signal's reason. */
  signal?: AbortSignal
}

export interface BrowserLoginDependencies {
  findChrome?: (explicitPath?: string) => Promise<string>
  /** The environment Chrome starts with; on Linux it names the desktop display. */
  browserEnvironment?: () => Promise<NodeJS.ProcessEnv>
  spawnChrome?: (executable: string, args: string[], env: NodeJS.ProcessEnv) => BrowserProcess
  connectCdp?: (browser: BrowserProcess) => Promise<CdpTransport>
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

/**
 * Connects over the pipe and waits for Chrome's first page. A Chrome that exits or never answers
 * here fails as before the pipe, with `TIMEOUT`: nothing was sent to Overleaf, so the sign-in can
 * simply be started again.
 */
async function openLoginPage(
  browser: BrowserProcess,
  connectCdp: (browser: BrowserProcess) => Promise<CdpTransport>,
  now: () => number,
  sleep: (ms: number) => Promise<void>
): Promise<{ cdp: CdpTransport; page: { targetId: string; type: string } }> {
  let cdp: CdpTransport | undefined
  try {
    cdp = await connectCdp(browser)
    // Chrome answers once it has started, which can take a few seconds the first time.
    const opened = now() + 10_000
    while (true) {
      const targets = await cdp.send<{
        targetInfos: Array<{ targetId: string; type: string }>
      }>('Target.getTargets', {}, undefined, 10_000)
      const page = targets.targetInfos.find(target => target.type === 'page')
      if (page !== undefined) return { cdp, page }
      if (now() >= opened || browser.exitCode !== null) {
        throw new McpError('NOT_FOUND', 'Chrome opened without a page for login.')
      }
      await sleep(100)
    }
  } catch (error) {
    cdp?.close()
    // A closed or missing pipe; a command that timed out is already TIMEOUT.
    if (!(error instanceof McpError) || (error.code !== 'OUTCOME_UNKNOWN' && error.code !== 'PROTOCOL_UNSUPPORTED')) {
      throw error
    }
    throw new McpError(
      'TIMEOUT',
      'Chrome did not open its login connection. Verify the browser installation and profile directory permissions, and close any window left from an earlier sign-in.',
      { cause: error }
    )
  }
}

async function connectOverPipe(browser: BrowserProcess): Promise<CdpTransport> {
  const [, , , input, output] = browser.stdio ?? []
  if (!(input instanceof Writable) || !(output instanceof Readable)) {
    throw new McpError('PROTOCOL_UNSUPPORTED', 'Chrome started without its DevTools pipe.')
  }
  return await Promise.resolve(new CdpClient(input, output))
}

function domainApplies(domain: string, hostname: string): boolean {
  const normalized = domain.replace(/^\./u, '').toLowerCase()
  const target = hostname.toLowerCase()
  return target === normalized || target.endsWith(`.${normalized}`)
}

async function cookiesToJar(cookies: BrowserCookie[], baseUrl: URL): Promise<CookieJar> {
  const jar = new CookieJar()
  for (const browserCookie of cookies) {
    // CDP returns cookies for the whole profile; retain only the configured Overleaf origin.
    if (!domainApplies(browserCookie.domain, baseUrl.hostname)) continue
    const domain = browserCookie.domain.replace(/^\./u, '')
    const cookie = new Cookie({
      key: browserCookie.name,
      value: browserCookie.value,
      domain,
      path: browserCookie.path || '/',
      secure: browserCookie.secure,
      httpOnly: browserCookie.httpOnly,
      expires: browserCookie.expires > 0 ? new Date(browserCookie.expires * 1000) : 'Infinity',
    })
    const protocol = browserCookie.secure ? 'https:' : baseUrl.protocol
    await jar.setCookie(cookie, `${protocol}//${baseUrl.hostname}${cookie.path ?? '/'}`)
  }
  return jar
}

/**
 * Opens an isolated Chrome profile and captures an authenticated Overleaf session.
 * The browser is closed after origin-scoped cookies have been collected.
 */
export async function captureBrowserSession(
  options: BrowserLoginOptions,
  dependencies: BrowserLoginDependencies = {}
): Promise<{ jar: CookieJar; cookieCount: number }> {
  const findChrome = dependencies.findChrome ?? findChromeExecutable
  const spawnChrome =
    dependencies.spawnChrome ??
    ((executable: string, args: string[], env: NodeJS.ProcessEnv) =>
      spawn(executable, args, { env, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], detached: false }))
  const browserEnvironment = dependencies.browserEnvironment ?? (async () => await chromeEnvironment())
  const connectCdp = dependencies.connectCdp ?? connectOverPipe
  const sleep = dependencies.sleep ?? defaultSleep
  const now = dependencies.now ?? Date.now
  const baseUrl = new URL(options.baseUrl)
  const stopIfAborted = (): void => {
    if (options.signal?.aborted) throw options.signal.reason ?? new McpError('TIMEOUT', 'The sign-in was stopped.')
  }

  stopIfAborted()
  // A dedicated profile avoids exposing or modifying the user's everyday browser session.
  await mkdir(options.browserProfileDir, { recursive: true, mode: 0o700 })
  // Left behind by releases that used a debugging port; it names a port that is gone.
  await rm(join(options.browserProfileDir, 'DevToolsActivePort'), { force: true })
  const executable = await findChrome(options.browserPath)
  const env = await browserEnvironment()
  options.onStatus?.('Opening a dedicated Chrome window for Overleaf login...')
  const browser = spawnChrome(executable, chromeLaunchArguments(options.browserProfileDir), env)
  let cdp: CdpTransport | undefined
  try {
    const opened = await openLoginPage(browser, connectCdp, now, sleep)
    cdp = opened.cdp
    const page = opened.page
    const attached = await cdp.send<{ sessionId: string }>('Target.attachToTarget', {
      targetId: page.targetId,
      flatten: true,
    })
    await cdp.send('Page.enable', {}, attached.sessionId)
    await cdp.send('Runtime.enable', {}, attached.sessionId)
    await cdp.send('Page.navigate', { url: new URL('/project', baseUrl).href }, attached.sessionId)
    options.onStatus?.('Sign in normally; this window will close after authentication succeeds.')

    const deadline = now() + options.timeoutMs
    while (now() < deadline) {
      stopIfAborted()
      if (browser.exitCode !== null || cdp.closed) {
        throw new McpError('AUTH_EXPIRED', 'Chrome closed before Overleaf login completed.')
      }
      try {
        // The project page's CSRF meta tag is a stronger authentication signal than a URL redirect.
        const state = await cdp.send<{
          result: {
            value?: { origin?: string; pathname?: string; csrfToken?: string | null }
          }
        }>(
          'Runtime.evaluate',
          {
            expression:
              '({ origin: location.origin, pathname: location.pathname, csrfToken: document.querySelector(\'meta[name=\\"ol-csrfToken\\"]\')?.content ?? null })',
            returnByValue: true,
          },
          attached.sessionId
        )
        const value = state.result.value
        if (
          value?.origin === baseUrl.origin &&
          value.pathname?.startsWith('/project') &&
          typeof value.csrfToken === 'string' &&
          value.csrfToken.length > 0
        ) {
          const result = await cdp.send<{ cookies: BrowserCookie[] }>('Storage.getCookies')
          const jar = await cookiesToJar(result.cookies, baseUrl)
          const cookieCount = jar.serializeSync()?.cookies?.length ?? 0
          if (cookieCount === 0) {
            throw new McpError('AUTH_EXPIRED', 'Overleaf login completed without usable cookies.')
          }
          return { jar, cookieCount }
        }
      } catch (error) {
        if (error instanceof McpError && error.code === 'AUTH_EXPIRED') throw error
        if (options.signal?.aborted) throw error
        // Navigation briefly destroys the execution context; polling resumes after the redirect.
      }
      await sleep(500)
    }
    stopIfAborted()
    throw new McpError(
      'TIMEOUT',
      `Overleaf login did not complete within ${Math.round(options.timeoutMs / 1000)} seconds.`
    )
  } finally {
    cdp?.close()
    if (browser.exitCode === null) browser.kill('SIGTERM')
  }
}
