import { describe, expect, it } from 'vitest'

import { ClaudeAuthError, fetchJsonWithDeadline } from '../../src/http.ts'
import {
  buildAuthorizeUrl,
  CLAUDE_AUTHORIZE_URL,
  CLAUDE_CLIENT_ID,
  CLAUDE_COPY_CODE_REDIRECT_URI,
  CLAUDE_SCOPES,
  CLAUDE_TOKEN_URL,
  createAuthorizationSession,
  exchangeAuthorizationCode,
  parseAuthorizationInput,
  parseTokenPayload,
  refreshAccessToken
} from '../../src/oauth.ts'

const ACCESS_TOKEN = 'access_token'
const REFRESH_TOKEN = 'refresh_token'
const EXPIRES_IN = 'expires_in'
const TOKEN_TYPE = 'token_type'
const ERROR_DESCRIPTION = 'error_description'
const GRANT_TYPE = 'grant_type'
const CLIENT_ID = 'client_id'
const REDIRECT_URI = 'redirect_uri'
const CODE_VERIFIER = 'code_verifier'
const ONE_HOUR_SECONDS = 3_600
const HTTP_BAD_REQUEST = 400
const HTTP_TOO_MANY_REQUESTS = 429
const SHORT_TIMEOUT_MS = 5
const CHUNK_BYTES = 65_536
const CHUNK_COUNT = 6
const LOOPBACK_REDIRECT = 'http://localhost:53692/callback'

const signal = () => new AbortController().signal

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const grant = {
  code: 'auth-code-123',
  state: 'state-123',
  verifier: 'pkce-verifier-123',
  redirectUri: 'http://localhost:1/callback'
}

const tokenBody = {
  [ACCESS_TOKEN]: 'sk-ant-oat01-access',
  [REFRESH_TOKEN]: 'sk-ant-ort01-refresh',
  [EXPIRES_IN]: 3600,
  [TOKEN_TYPE]: 'Bearer'
}

describe('buildAuthorizeUrl', () => {
  it('carries every documented parameter', () => {
    const url = new URL(
      buildAuthorizeUrl({
        redirectUri: 'http://localhost:53692/callback',
        state: 'state-1',
        challenge: 'challenge-1'
      })
    )

    expect(`${url.origin}${url.pathname}`).toBe(CLAUDE_AUTHORIZE_URL)
    expect(url.searchParams.get('code')).toBe('true')
    expect(url.searchParams.get('client_id')).toBe(CLAUDE_CLIENT_ID)
    expect(url.searchParams.get('response_type')).toBe('code')
    expect(url.searchParams.get('redirect_uri')).toBe('http://localhost:53692/callback')
    expect(url.searchParams.get('scope')).toBe(CLAUDE_SCOPES.join(' '))
    expect(url.searchParams.get('code_challenge')).toBe('challenge-1')
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.get('state')).toBe('state-1')
  })
})

describe('createAuthorizationSession', () => {
  it('creates a verifier and a matching S256 challenge', async () => {
    const { verifier, challenge } = await createAuthorizationSession()

    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/)
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
    const expected = btoa(String.fromCharCode(...new Uint8Array(digest)))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
    expect(challenge).toBe(expected)
  })

  it('does not reuse a verifier', async () => {
    const first = await createAuthorizationSession()
    const second = await createAuthorizationSession()
    expect(first.state).not.toBe(second.state)
    expect(first.verifier).not.toBe(second.verifier)
  })
})

const FIXTURE_STATE = 'this-login-state'
const signInLink = buildAuthorizeUrl({
  redirectUri: CLAUDE_COPY_CODE_REDIRECT_URI,
  state: FIXTURE_STATE,
  challenge: 'test-s256-challenge'
})

it.each(['Ab3_xY9=', 'Ab3=xY9', 'Ab3xY9='])('reads the bare code %s', (input) => {
  expect(parseAuthorizationInput(input, signInLink)).toEqual({ code: input })
})

it.each([
  '/authorize?code=true&client_',
  'code_challenge=test-s256-challenge&code_challenge_method=S256',
  'ode=true&client_id=',
  '&response_type=code&redirect_uri=',
  FIXTURE_STATE
])('rejects the fragment %s of the sign-in link shown for this login', (input) => {
  expect(() => parseAuthorizationInput(` ${input} `, signInLink)).toThrow(
    'That is the sign-in link. Paste the address you land on after signing in.'
  )
})

it('reads a full redirect URL', () => {
  expect(parseAuthorizationInput('https://platform.claude.com/oauth/code/callback?code=abc&state=def')).toEqual({
    code: 'abc',
    state: 'def'
  })
})

it('reads the code#state form Claude shows', () => {
  expect(parseAuthorizationInput('abc#def')).toEqual({ code: 'abc', state: 'def' })
})

it('reads a query string without a path', () => {
  expect(parseAuthorizationInput('code=abc&state=def')).toEqual({ code: 'abc', state: 'def' })
  expect(parseAuthorizationInput('code=abc&state=/oauth/authorizex')).toEqual({
    code: 'abc',
    state: '/oauth/authorizex'
  })
})

it('reads a bare code', () => {
  expect(parseAuthorizationInput('  abc  ')).toEqual({ code: 'abc' })
})

it('returns nothing for empty input', () => {
  expect(parseAuthorizationInput('   ')).toEqual({})
})

it.each([
  ['<', '>'],
  ['"', '"'],
  ["'", "'"],
  ['`', '`']
])('reads a redirect URL wrapped in %s%s', (open, close) => {
  expect(
    parseAuthorizationInput(` ${open}https://platform.claude.com/oauth/code/callback?code=abc&state=def${close} `)
  ).toEqual({ code: 'abc', state: 'def' })
})

it('reads a quoted code#state', () => {
  expect(parseAuthorizationInput('"abc#def"')).toEqual({ code: 'abc', state: 'def' })
})

it.each([
  'localhost:53692/callback?code=abc&state=def',
  'platform.claude.com/oauth/code/callback?code=abc&state=def',
  '/callback?code=abc&state=def',
  `${LOOPBACK_REDIRECT}?code=abc&state=def#fragment`
])('reads the code and state from the pasted redirect %s', (input) => {
  expect(parseAuthorizationInput(input)).toEqual({ code: 'abc', state: 'def' })
})

it.each([
  [
    `${LOOPBACK_REDIRECT}?error=access_denied&error_description=${encodeURIComponent('User denied')}&state=def`,
    'Claude sign-in was declined: User denied'
  ],
  ['/callback?error=access_denied&state=def', 'Claude sign-in was declined: access_denied'],
  ['/callback?error=access_denied&error_description=&state=def', 'Claude sign-in was declined: access_denied'],
  ['/callback?error=temporarily_unavailable&state=def', 'Claude sign-in failed: temporarily_unavailable'],
  ['error=access_denied&state=def', 'Claude sign-in was declined: access_denied']
])('reads a pasted error %s with its state', (input, failure) => {
  expect(parseAuthorizationInput(input)).toEqual({ code: undefined, state: 'def', failure })
})

it.each([
  'https://claude.com/cai/oauth/authorize?code=true',
  'https://claude.com/cai/oauth/authorize?code=tr',
  'claude.com/cai/oauth/authorize?code=true&client_',
  'https://claude.ai/oauth/authorize?code=true&client_',
  'https://claude.com/cai/oauth \n /authorize?code=true',
  ' https://claude.com/cai/oauth \n /authorize?code=true&client_ '
])('rejects a partly copied sign-in link %s', (input) => {
  expect(() => parseAuthorizationInput(input)).toThrow(
    'That is the sign-in link. Paste the address you land on after signing in.'
  )
})

it('rejects the sign-in link itself', () => {
  const link = buildAuthorizeUrl({
    redirectUri: CLAUDE_COPY_CODE_REDIRECT_URI,
    state: 'def',
    challenge: 'challenge'
  })
  expect(() => parseAuthorizationInput(link)).toThrow(ClaudeAuthError)
  expect(() => parseAuthorizationInput(link)).toThrow(
    'That is the sign-in link. Paste the address you land on after signing in.'
  )
})

describe('parseTokenPayload', () => {
  it('accepts a bearer token response', () => {
    expect(parseTokenPayload(tokenBody)).toEqual({
      access: 'sk-ant-oat01-access',
      refresh: 'sk-ant-ort01-refresh',
      expiresIn: 3600
    })
  })

  it('allows a refresh response without a new refresh token', () => {
    expect(parseTokenPayload({ [ACCESS_TOKEN]: 'a', [EXPIRES_IN]: 60 })).toEqual({
      access: 'a',
      refresh: undefined,
      expiresIn: 60
    })
  })

  it('assumes an hour when expiry is missing', () => {
    expect(parseTokenPayload({ [ACCESS_TOKEN]: 'a' }).expiresIn).toBe(ONE_HOUR_SECONDS)
  })

  it('rejects a non-object response', () => {
    expect(() => parseTokenPayload('nope')).toThrow(ClaudeAuthError)
  })

  it('rejects a response without an access token', () => {
    expect(() => parseTokenPayload({ [REFRESH_TOKEN]: 'r' })).toThrow(/access token/)
  })

  it('rejects an unsupported token type', () => {
    expect(() => parseTokenPayload({ [ACCESS_TOKEN]: 'a', [TOKEN_TYPE]: 'mac' })).toThrow(/unsupported token type/)
  })
})

it('posts the documented authorization_code grant', async () => {
  let captured: { url: string; body: unknown; headers: unknown } | undefined
  const payload = await exchangeAuthorizationCode(
    {
      code: 'abc',
      state: 'state-123',
      verifier: 'verifier',
      redirectUri: 'http://localhost:1/callback'
    },
    {
      signal: signal(),
      fetch: async (url, init) => {
        captured = { url, body: await new Request(url, init).json(), headers: init.headers }
        return json(tokenBody)
      }
    }
  )

  expect(payload.access).toBe('sk-ant-oat01-access')
  expect(captured?.url).toBe(CLAUDE_TOKEN_URL)
  expect(captured?.body).toEqual({
    [GRANT_TYPE]: 'authorization_code',
    [CLIENT_ID]: CLAUDE_CLIENT_ID,
    code: 'abc',
    state: 'state-123',
    [REDIRECT_URI]: 'http://localhost:1/callback',
    [CODE_VERIFIER]: 'verifier'
  })
  expect(captured?.headers).toMatchObject({
    'content-type': 'application/json',
    accept: 'application/json'
  })
})

it('explains a rejected authorization code so the user knows to try again', async () => {
  const exchange = exchangeAuthorizationCode(grant, {
    signal: signal(),
    fetch: async () => json({ error: 'invalid_grant' }, HTTP_BAD_REQUEST)
  })
  await expect(exchange).rejects.toThrow(
    'Claude rejected the authorization code (invalid_grant). It may have expired or already been used. Run `/login anthropic` to try again.'
  )
})

it('reports rate limiting', async () => {
  await expect(
    exchangeAuthorizationCode(grant, { signal: signal(), fetch: async () => json({}, HTTP_TOO_MANY_REQUESTS) })
  ).rejects.toThrow(/rate limiting/)
})

it('includes the provider error description without echoing the body', async () => {
  await expect(
    exchangeAuthorizationCode(grant, {
      signal: signal(),
      fetch: async () => json({ error: 'invalid_request', [ERROR_DESCRIPTION]: 'bad redirect' }, HTTP_BAD_REQUEST)
    })
  ).rejects.toThrow('Claude sign-in failed (HTTP 400): invalid_request: bad redirect.')
})

it("reads Anthropic's object-shaped error payloads", async () => {
  await expect(
    exchangeAuthorizationCode(grant, {
      signal: signal(),
      fetch: async () =>
        json({ error: { type: 'invalid_grant', message: 'Refresh token is invalid' } }, HTTP_BAD_REQUEST)
    })
  ).rejects.toThrow(/invalid_grant.*\/login anthropic/s)
})

it('survives a non-JSON error body', async () => {
  await expect(
    exchangeAuthorizationCode(grant, {
      signal: signal(),
      fetch: async () => new Response('<html>oops</html>', { status: 500 })
    })
  ).rejects.toThrow(/HTTP 500/)
})

it('reports an unreachable token endpoint', async () => {
  await expect(
    exchangeAuthorizationCode(grant, {
      signal: signal(),
      fetch: async () => {
        throw new Error('getaddrinfo ENOTFOUND')
      }
    })
  ).rejects.toThrow(/Could not reach/)
})

it('reports cancellation', async () => {
  const controller = new AbortController()
  controller.abort()
  await expect(
    exchangeAuthorizationCode(grant, {
      signal: controller.signal,
      fetch: async () => {
        throw new Error('aborted')
      }
    })
  ).rejects.toThrow(/cancelled/)
})

it('reports a timeout', async () => {
  await expect(
    refreshAccessToken('refresh', {
      signal: signal(),
      timeoutMs: 5,
      fetch: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        })
    })
  ).rejects.toThrow(/did not answer/)
})

describe('refreshAccessToken', () => {
  it("reports the caller's timeout signal as a timeout, not a cancellation", async () => {
    await expect(
      refreshAccessToken('refresh', {
        signal: AbortSignal.timeout(SHORT_TIMEOUT_MS),
        fetch: (_input, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
          })
      })
    ).rejects.toThrow(/did not answer/)
  })

  it('explains a rejected refresh token so the user knows to sign in again', async () => {
    await expect(
      refreshAccessToken('refresh', {
        signal: signal(),
        fetch: async () => json({ error: 'invalid_grant' }, HTTP_BAD_REQUEST)
      })
    ).rejects.toThrow('Claude rejected the saved sign-in (invalid_grant). Run `/login anthropic` to sign in again.')
  })

  it('redacts submitted secrets that the server echoes in an error', async () => {
    await expect(
      refreshAccessToken('sk-ant-ort01-refresh', {
        signal: signal(),
        fetch: async () =>
          json(
            {
              error: 'invalid_request',
              [ERROR_DESCRIPTION]: 'bad refresh_token=sk-ant-ort01-refresh'
            },
            HTTP_BAD_REQUEST
          )
      })
    ).rejects.toThrow('Claude sign-in failed (HTTP 400): invalid_request: bad refresh_token=[redacted].')
  })
})

it('rejects oversized streamed token and usage responses and cancels the reader', async () => {
  for (const url of [CLAUDE_TOKEN_URL, 'https://api.anthropic.com/api/oauth/usage']) {
    let cancelled = false
    let chunks = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunks++ === CHUNK_COUNT) controller.close()
        else controller.enqueue(new Uint8Array(CHUNK_BYTES).fill(' '.charCodeAt(0)))
      },
      cancel() {
        cancelled = true
      }
    })
    await expect(
      fetchJsonWithDeadline(
        url,
        {},
        {
          timeoutMs: 1000,
          fetch: async () => new Response(body, { headers: { 'content-length': '1' } })
        }
      )
    ).rejects.toThrow(/too large/i)
    expect(cancelled).toBe(true)
  }
})

it('decodes UTF-8 split across response chunks', async () => {
  const encoder = new TextEncoder()
  const bytes = encoder.encode('{"message":"café"}')
  const splitAt = encoder.encode('{"message":"caf').byteLength + 1
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.slice(0, splitAt))
      controller.enqueue(bytes.slice(splitAt))
      controller.close()
    }
  })
  await expect(
    fetchJsonWithDeadline(
      'https://example.test',
      {},
      {
        timeoutMs: 1000,
        fetch: async () => new Response(body)
      }
    )
  ).resolves.toMatchObject({ payload: { message: 'café' } })
})

it('strips terminal controls from callback and token diagnostics after redaction', async () => {
  const red = '\u001b[31m'
  const bell = '\u0007'
  const controls = red + bell
  const description = encodeURIComponent(`Denied${controls}\u009b`)
  expect(parseAuthorizationInput(`error=access_denied&error_description=${description}`).failure).toBe(
    'Claude sign-in was declined: Denied'
  )
  await expect(
    exchangeAuthorizationCode(grant, {
      signal: signal(),
      fetch: async () =>
        json({ error: `bad${red}`, [ERROR_DESCRIPTION]: `secret ${grant.code}${bell}` }, HTTP_BAD_REQUEST)
    })
  ).rejects.toThrow('Claude sign-in failed (HTTP 400): bad: secret [redacted].')
  expect(() => parseTokenPayload({ [ACCESS_TOKEN]: 'a', [TOKEN_TYPE]: `bad${controls}` })).toThrow(
    'Claude token response used unsupported token type "bad".'
  )
})

describe('copy code redirect', () => {
  it('matches the Claude Code manual redirect', () => {
    expect(CLAUDE_COPY_CODE_REDIRECT_URI).toBe('https://platform.claude.com/oauth/code/callback')
  })
})
