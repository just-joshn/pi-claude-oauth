import invariant from 'node:assert/strict'
import { createHash } from 'node:crypto'

import type { OAuthAuthInfo, OAuthPrompt, OAuthSelectPrompt } from '@earendil-works/pi-ai'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { startLoopbackServer } from '../../src/callback-server.ts'
import { ClaudeAuthError } from '../../src/http.ts'
import { type LoginCallbacks, type LoginDependencies, login } from '../../src/login.ts'
import { buildAuthorizeUrl, CLAUDE_AUTHORIZE_URL, CLAUDE_COPY_CODE_REDIRECT_URI } from '../../src/oauth.ts'

const ACCESS_TOKEN = 'access_token'
const REFRESH_TOKEN = 'refresh_token'
const EXPIRES_IN = 'expires_in'
const GRANT_TYPE = 'grant_type'
const REDIRECT_URI = 'redirect_uri'
const HTTP_OK = 200
const ONE_HOUR_MS = 3_600_000

function createCallbacks(method: string, answers: string[] = []) {
  const authEvents: OAuthAuthInfo[] = []
  const progress: string[] = []
  const selects: OAuthSelectPrompt[] = []
  const prompts: OAuthPrompt[] = []
  const controller = new AbortController()
  let next = 0

  const callbacks: LoginCallbacks = {
    signal: controller.signal,
    onAuth: (info) => authEvents.push(info),
    onProgress: (message) => progress.push(message),
    onSelect: async (prompt) => {
      selects.push(prompt)
      return method
    },
    onPrompt: async (prompt) => {
      prompts.push(prompt)
      const answer = answers[next++]
      if (answer !== undefined) return answer
      return new Promise<string>(() => undefined)
    }
  }

  return { callbacks, authEvents, progress, selects, prompts, controller }
}

const tokenResponse = (): Response =>
  new Response(
    JSON.stringify({
      [ACCESS_TOKEN]: 'sk-ant-oat01-access',
      [REFRESH_TOKEN]: 'refresh',
      [EXPIRES_IN]: 3600
    }),
    { status: 200 }
  )

const recordExchange = () => {
  const calls: unknown[] = []
  const dependencies: LoginDependencies = {
    fetch: async (url, init) => {
      calls.push(await new Request(url, init).json())
      return tokenResponse()
    }
  }
  return { calls, dependencies }
}

const authUrl = (authEvents: OAuthAuthInfo[]): URL => {
  const [event] = authEvents
  if (!event) throw new Error('no auth_url event')
  return new URL(event.url)
}

function pastingOnce(method: string, paste: (state: string) => string) {
  const fake = createCallbacks(method)
  let pasted = false
  const callbacks: LoginCallbacks = {
    ...fake.callbacks,
    onPrompt: async (prompt) => {
      fake.prompts.push(prompt)
      if (pasted) {
        throw new Error('Login cancelled')
      }
      pasted = true
      return paste(authUrl(fake.authEvents).searchParams.get('state') ?? '')
    }
  }
  return { ...fake, callbacks }
}

function verifyPkceExchange(call: unknown, url: URL): void {
  if (!call || typeof call !== 'object' || !('code_verifier' in call) || typeof call.code_verifier !== 'string') {
    throw new Error('Expected a PKCE verifier in the exchange')
  }
  const state = url.searchParams.get('state')
  invariant.ok(state, 'Expected a state in the sign-in URL')
  invariant.ok('state' in call && call.state === state, 'Exchange must retain the sign-in state')
  invariant.ok(!url.href.includes(call.code_verifier), 'The sign-in URL must not include the verifier')
  invariant.equal(
    url.searchParams.get('code_challenge'),
    createHash('sha256').update(call.code_verifier).digest('base64url')
  )
}

describe('setup-token import', () => {
  const name = 'CLAUDE_CODE_OAUTH_TOKEN'
  beforeEach(() => {
    vi.stubEnv(name, 'sk-ant-oat01-env-fixture')
  })

  it('offers browser, headless, and long-lived token methods', async () => {
    const { callbacks, selects } = createCallbacks('setup_token', ['sk-ant-oat01-token'])
    await login(callbacks)

    const [select] = selects
    expect(select).toBeDefined()
    expect(select?.message).toContain('extra usage')
    expect(select?.options.map((option) => option.id)).toEqual(['browser', 'copy_code', 'setup_token'])
  })

  it('imports the environment token without asking for it or displaying it', async () => {
    const { callbacks, selects, prompts, authEvents, progress } = createCallbacks('setup_token', ['wrong-input'])
    const credential = await login(callbacks)
    expect(credential).toMatchObject({
      type: 'oauth',
      access: 'sk-ant-oat01-env-fixture',
      refresh: ''
    })
    expect(selects).toHaveLength(1)
    expect(prompts).toHaveLength(0)
    expect(JSON.stringify([selects, prompts, authEvents, progress])).not.toContain('sk-ant-oat01-env-fixture')
  })

  it.each([undefined, '', '  '])('asks for the environment token when it is unset (%j)', async (value) => {
    vi.stubEnv(name, value)
    const { callbacks, selects, prompts } = createCallbacks('setup_token', ['sk-ant-oat01-decoy'])
    await expect(login(callbacks)).rejects.toThrow(/Set CLAUDE_CODE_OAUTH_TOKEN/)
    expect(selects).toHaveLength(1)
    expect(prompts).toHaveLength(0)
  })

  it.each(['"sk-ant-oat01-AAAA"', 'sk-ant-oat01-AAAA\nBBBB', 'sk-ant-api03-AAAA'])(
    'says the environment token is set but unusable without echoing it (%j)',
    async (value) => {
      vi.stubEnv(name, value)
      const { callbacks, selects, prompts } = createCallbacks('setup_token', ['sk-ant-oat01-decoy'])
      const attempt = login(callbacks)
      await expect(attempt).rejects.toThrow(ClaudeAuthError)
      await expect(attempt).rejects.toThrow(/CLAUDE_CODE_OAUTH_TOKEN is set/)
      await expect(attempt).rejects.not.toThrow(/AAAA/)
      expect(selects).toHaveLength(1)
      expect(prompts).toHaveLength(0)
    }
  )
})

it('exchanges a pasted copy-code result', async () => {
  const { callbacks, authEvents } = createCallbacks('copy_code', ['the-code'])
  const { calls, dependencies } = recordExchange()

  const credential = await login(callbacks, dependencies)

  expect(credential.access).toBe('sk-ant-oat01-access')
  expect(credential.refresh).toBe('refresh')
  expect(calls[0]).toMatchObject({
    [GRANT_TYPE]: 'authorization_code',
    code: 'the-code',
    [REDIRECT_URI]: CLAUDE_COPY_CODE_REDIRECT_URI
  })
  verifyPkceExchange(calls[0], authUrl(authEvents))
  expect(authUrl(authEvents).searchParams.get('redirect_uri')).toBe(CLAUDE_COPY_CODE_REDIRECT_URI)
  expect(authUrl(authEvents).searchParams.get('code_challenge_method')).toBe('S256')
})

it('rejects an initial exchange that cannot produce a refreshable credential', async () => {
  const { callbacks } = createCallbacks('copy_code', ['the-code'])

  await expect(
    login(callbacks, {
      fetch: async () => Response.json({ [ACCESS_TOKEN]: 'fixture', [EXPIRES_IN]: 3600 })
    })
  ).rejects.toThrow(/did not include a refresh token/)
})

it('keeps one copy-code sign-in open across blank and invalid pastes', async () => {
  const pastes = ['', 'wrong-code#other-state', '   ', 'the-code']
  const { callbacks, authEvents, progress, selects, prompts } = createCallbacks('copy_code', pastes)
  const { calls, dependencies } = recordExchange()

  await login(callbacks, dependencies)

  expect(selects).toHaveLength(1)
  expect(prompts).toHaveLength(pastes.length)
  expect(authEvents).toHaveLength(1)
  expect(progress).toHaveLength(2)
  expect(progress[0]).toContain('different request')
  expect(progress[1]).toContain('Exchanging')
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatchObject({ code: 'the-code' })
  verifyPkceExchange(calls[0], authUrl(authEvents))
})

it.each([
  [
    'the sign-in link',
    buildAuthorizeUrl({
      redirectUri: CLAUDE_COPY_CODE_REDIRECT_URI,
      state: 'state',
      challenge: 'challenge'
    }),
    'That is the sign-in link. Paste the address you land on after signing in.'
  ],
  ['a result from another request', 'the-code#other-state', 'belongs to a different request'],
  ['a result without a code', '/callback?scope=user', 'No authorization code was found']
])('explains why %s was refused and asks again', async (_name, paste, reason) => {
  const { callbacks, progress, prompts } = createCallbacks('copy_code', [paste, 'the-code'])
  const { calls, dependencies } = recordExchange()

  await login(callbacks, dependencies)

  expect(progress[0]).toContain(reason)
  expect(prompts).toHaveLength(2)
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatchObject({ code: 'the-code' })
})

it("asks again when a fragment of this login's sign-in link is pasted", async () => {
  let link = ''
  let pastes = 0
  const notices: string[] = []
  const callbacks: LoginCallbacks = {
    signal: new AbortController().signal,
    onAuth: (info) => {
      link = info.url
    },
    onProgress: (message) => {
      if (!message.startsWith('Exchanging')) notices.push(message)
    },
    onSelect: async () => 'copy_code',
    onPrompt: async () => {
      pastes += 1
      return pastes === 1 ? link.slice(link.indexOf('state=') + 'state='.length) : 'the-code'
    }
  }
  const { calls, dependencies } = recordExchange()

  await login(callbacks, dependencies)

  expect(notices).toEqual(['That is the sign-in link. Paste the address you land on after signing in.'])
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatchObject({ code: 'the-code' })
})

it('ends the sign-in when the pasted result reports a denial', async () => {
  const { callbacks, prompts } = createCallbacks('copy_code', ['/callback?error=access_denied', 'the-code'])
  const { calls, dependencies } = recordExchange()

  const attempt = login(callbacks, dependencies)
  await expect(attempt).rejects.toThrow(ClaudeAuthError)
  await expect(attempt).rejects.toThrow(/declined/)
  expect(prompts).toHaveLength(1)
  expect(calls).toHaveLength(0)
})

it("ends the sign-in with the provider's reason when this request was denied", async () => {
  const { callbacks, prompts } = pastingOnce(
    'copy_code',
    (state) => `/callback?error=access_denied&error_description=User%20denied&state=${state}`
  )
  const { calls, dependencies } = recordExchange()

  const attempt = login(callbacks, dependencies)
  await expect(attempt).rejects.toThrow(ClaudeAuthError)
  await expect(attempt).rejects.toThrow('Claude sign-in was declined: User denied')
  expect(prompts).toHaveLength(1)
  expect(calls).toHaveLength(0)
})

it('ends the sign-in as failed, not declined, when the pasted result reports a server error', async () => {
  const { callbacks, prompts } = pastingOnce(
    'copy_code',
    (state) => `/callback?error=temporarily_unavailable&state=${state}`
  )
  const { calls, dependencies } = recordExchange()

  const attempt = login(callbacks, dependencies)
  await expect(attempt).rejects.toThrow(ClaudeAuthError)
  await expect(attempt).rejects.toThrow('Claude sign-in failed: temporarily_unavailable')
  expect(prompts).toHaveLength(1)
  expect(calls).toHaveLength(0)
})

it('exchanges a copy-code result wrapped in backticks', async () => {
  const { callbacks } = pastingOnce('copy_code', (state) => `\`the-code#${state}\``)
  const { calls, dependencies } = recordExchange()

  await login(callbacks, dependencies)

  expect(calls[0]).toMatchObject({ code: 'the-code' })
})

it('asks again when a denial from another browser sign-in is pasted', async () => {
  const { callbacks, progress, prompts } = createCallbacks('browser', [
    'http://localhost:53692/callback?error=access_denied&error_description=The+user+denied+access&state=other-state',
    'pasted-code'
  ])
  const { calls, dependencies } = recordExchange()

  await login(callbacks, {
    ...dependencies,
    startServer: async () => {
      throw new Error('port in use')
    }
  })

  expect(progress[0]).toBe('The pasted sign-in result belongs to a different request.')
  expect(prompts).toHaveLength(2)
  expect(calls[0]).toMatchObject({ code: 'pasted-code' })
})

it('exchanges the code from the local browser callback', async () => {
  const { callbacks, authEvents } = createCallbacks('browser')
  const { calls, dependencies } = recordExchange()
  const redirectUri = 'http://localhost:53692/callback'

  const credential = await login(callbacks, {
    ...dependencies,
    startServer: async () => ({
      redirectUri,
      waitForCode: async () => 'callback-code',
      close: vi.fn()
    })
  })

  expect(credential.access).toBe('sk-ant-oat01-access')
  const url = authUrl(authEvents)
  verifyPkceExchange(calls[0], url)
  expect(calls[0]).toMatchObject({ code: 'callback-code', [REDIRECT_URI]: redirectUri })
  expect(url.origin + url.pathname).toBe(CLAUDE_AUTHORIZE_URL)
  expect(url.searchParams.get('redirect_uri')).toBe(redirectUri)
  expect(url.searchParams.get('code')).toBe('true')
})

it('keeps waiting for the browser after a blank paste', async () => {
  const { callbacks, prompts } = createCallbacks('browser', [''])
  const { calls, dependencies } = recordExchange()
  const close = vi.fn()

  await login(callbacks, {
    ...dependencies,
    startServer: async () => ({
      redirectUri: 'http://localhost:1234/callback',
      waitForCode: () => new Promise<string>((resolve) => setTimeout(resolve, 0, 'callback-code')),
      close
    })
  })

  expect(prompts).toHaveLength(2)
  expect(close).toHaveBeenCalled()
  expect(calls[0]).toMatchObject({ code: 'callback-code' })
})

it('accepts the browser redirect after an invalid paste', async () => {
  const { callbacks, authEvents, progress, prompts } = createCallbacks('browser', ['the-code#other-state'])
  const { calls, dependencies } = recordExchange()

  const pending = login(callbacks, {
    ...dependencies,
    startServer: (options) => startLoopbackServer({ ...options, ports: [0] })
  })
  await vi.waitFor(() => expect(prompts).toHaveLength(2))

  const url = authUrl(authEvents)
  const redirect = new URL(url.searchParams.get('redirect_uri') ?? '')
  redirect.searchParams.set('code', 'callback-code')
  redirect.searchParams.set('state', url.searchParams.get('state') ?? '')
  const response = await fetch(redirect)
  await response.body?.cancel()

  expect(response.status).toBe(HTTP_OK)
  await pending
  expect(progress).toContain('The pasted sign-in result belongs to a different request.')
  expect(calls[0]).toMatchObject({ code: 'callback-code' })
})

it('releases the listener before exchanging a manually entered browser code', async () => {
  const pendingCallback = Promise.withResolvers<string>()
  const { callbacks } = createCallbacks('browser', ['pasted-code'])
  const close = vi.fn()
  await login(callbacks, {
    startServer: async () => ({
      redirectUri: 'http://localhost:1234/callback',
      waitForCode: () => pendingCallback.promise,
      close
    }),
    fetch: async () => {
      expect(close).toHaveBeenCalled()
      return tokenResponse()
    }
  })
})

it('completes sign-in from a browser redirect that arrives an hour later', async () => {
  const { callbacks, authEvents } = createCallbacks('browser')
  const { calls, dependencies } = recordExchange()
  const started = Promise.withResolvers<void>()

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  let pending: Promise<unknown>
  try {
    pending = login(callbacks, {
      ...dependencies,
      startServer: async (options) => {
        const server = await startLoopbackServer({ ...options, ports: [0] })
        started.resolve()
        return server
      }
    })
    await started.promise
    vi.advanceTimersByTime(ONE_HOUR_MS)
  } finally {
    vi.useRealTimers()
  }
  await vi.waitFor(() => authUrl(authEvents))

  const url = authUrl(authEvents)
  const redirect = new URL(url.searchParams.get('redirect_uri') ?? '')
  redirect.searchParams.set('code', 'late-code')
  redirect.searchParams.set('state', url.searchParams.get('state') ?? '')
  const response = await fetch(redirect)
  await response.body?.cancel()

  expect(response.status).toBe(HTTP_OK)
  await pending
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatchObject({ code: 'late-code' })
})

it('accepts a pasted redirect URL when no callback server can start', async () => {
  const { callbacks } = createCallbacks('browser', ['http://localhost:53692/callback?code=pasted-code'])
  const { calls, dependencies } = recordExchange()

  await login(callbacks, {
    ...dependencies,
    startServer: async () => {
      throw new Error('port in use')
    }
  })

  expect(calls[0]).toMatchObject({
    code: 'pasted-code',
    [REDIRECT_URI]: 'http://localhost:53692/callback'
  })
})

it.each(['copy_code', 'browser'])('ignores a paste that resolves after %s sign-in is cancelled', async (method) => {
  const { callbacks: base, controller, progress, prompts } = createCallbacks(method)
  const { calls, dependencies } = recordExchange()
  const entered = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<string>()
  const callbacks: LoginCallbacks = {
    ...base,
    onPrompt: (prompt) => {
      prompts.push(prompt)
      if (prompts.length > 1) {
        return Promise.reject(new Error('Unexpected retry'))
      }
      entered.resolve()
      return answer.promise
    }
  }
  const pending = login(callbacks, {
    ...dependencies,
    startServer: async () => {
      throw new Error('no server')
    }
  })
  await entered.promise
  controller.abort()
  answer.resolve('the-code#other-state')

  await expect(pending).rejects.toBeDefined()
  expect(prompts).toHaveLength(1)
  expect(progress).toHaveLength(0)
  expect(calls).toHaveLength(0)
})

it('ignores a late invalid paste after the browser callback completes', async () => {
  const { callbacks: base, progress, prompts } = createCallbacks('browser')
  const { calls, dependencies } = recordExchange()
  const answer = Promise.withResolvers<string>()
  const callbacks: LoginCallbacks = {
    ...base,
    onPrompt: (prompt) => {
      prompts.push(prompt)
      if (prompts.length > 1) {
        return Promise.reject(new Error('Unexpected retry'))
      }
      return answer.promise
    }
  }
  await login(callbacks, {
    ...dependencies,
    startServer: async () => ({
      redirectUri: 'http://localhost:1234/callback',
      waitForCode: async () => 'callback-code',
      close: vi.fn()
    })
  })
  answer.resolve('the-code#other-state')
  await answer.promise
  await Promise.resolve()

  expect(prompts).toHaveLength(1)
  expect(progress).toEqual(['Exchanging the authorization code for tokens...'])
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatchObject({ code: 'callback-code' })
})

it('cancels the login when the user aborts', async () => {
  const { callbacks, controller, authEvents } = createCallbacks('browser')
  const pending = login(callbacks, {
    startServer: async () => {
      throw new Error('no server')
    }
  })

  controller.abort(new Error('Login cancelled'))
  await expect(pending).rejects.toThrow(/cancelled/i)
  expect(authEvents).toHaveLength(0)
})

it('rejects an unknown method', async () => {
  const { callbacks } = createCallbacks('bogus')
  await expect(login(callbacks)).rejects.toThrow(/Unknown Claude login method/)
})
