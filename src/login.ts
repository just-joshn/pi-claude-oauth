import type { OAuthCredential, OAuthLoginCallbacks, OAuthPrompt } from '@earendil-works/pi-ai'

import { DEFAULT_REDIRECT_URI, type LoopbackServer, startLoopbackServer } from './callback-server.ts'
import { CLAUDE_CODE_OAUTH_TOKEN_ENV, setupTokenCredential, toOauthCredential } from './credential.ts'
import { ClaudeAuthError, type FetchLike } from './http.ts'
import {
  type AuthorizationGrant,
  buildAuthorizeUrl,
  CLAUDE_COPY_CODE_REDIRECT_URI,
  createAuthorizationSession,
  exchangeAuthorizationCode,
  InvalidPasteError,
  parseAuthorizationInput
} from './oauth.ts'

export type LoginCallbacks = Pick<OAuthLoginCallbacks, 'onAuth' | 'onPrompt' | 'onProgress' | 'onSelect' | 'signal'>

const BILLING_WARNING = 'Third-party harness usage is billed per token as extra usage, outside your plan limits.'

export interface LoginDependencies {
  readonly fetch?: FetchLike
  readonly startServer?: typeof startLoopbackServer
}

interface PendingSignIn {
  readonly state: string
  readonly signInLink: string
}

async function waitForPrompt<T>(signal: AbortSignal, ask: () => Promise<T>): Promise<T> {
  const { promise: cancelled, reject } = Promise.withResolvers<never>()
  const onAbort = () => reject(signal.reason)
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    const response = Promise.resolve().then(() => {
      signal.throwIfAborted()
      return ask()
    })
    const result = await Promise.race([response, cancelled])
    signal.throwIfAborted()
    return result
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

function requireCode(input: string, pending: PendingSignIn): string {
  const parsed = parseAuthorizationInput(input, pending.signInLink)
  if (parsed.state !== undefined && parsed.state !== pending.state) {
    throw new InvalidPasteError('The pasted sign-in result belongs to a different request.')
  }
  if (parsed.failure) {
    throw new ClaudeAuthError(parsed.failure)
  }
  if (!parsed.code) {
    throw new InvalidPasteError('No authorization code was found in that sign-in result.')
  }
  return parsed.code
}

async function promptForCode(
  callbacks: LoginCallbacks,
  prompt: OAuthPrompt,
  signal: AbortSignal,
  pending: PendingSignIn
): Promise<string> {
  for (;;) {
    signal.throwIfAborted()
    const pasted = await waitForPrompt(signal, () => callbacks.onPrompt(prompt))
    signal.throwIfAborted()
    if (!pasted.trim()) continue
    try {
      return requireCode(pasted, pending)
    } catch (error) {
      if (!(error instanceof InvalidPasteError)) {
        throw error
      }
      callbacks.onProgress?.(error.message)
    }
  }
}

async function readBrowserCode(
  callbacks: LoginCallbacks,
  signal: AbortSignal,
  server: LoopbackServer | undefined,
  placeholder: string,
  pending: PendingSignIn
): Promise<string> {
  const dismissPrompt = new AbortController()
  const pasted = promptForCode(
    callbacks,
    {
      message: 'Complete sign-in in the browser, or paste the authorization code or redirect URL here:',
      placeholder
    },
    AbortSignal.any([signal, dismissPrompt.signal]),
    pending
  )
  if (!server) return pasted

  try {
    return await Promise.race([server.waitForCode(), pasted])
  } finally {
    dismissPrompt.abort()
  }
}

async function exchangeCode(
  callbacks: LoginCallbacks,
  signal: AbortSignal,
  dependencies: LoginDependencies,
  grant: AuthorizationGrant
): Promise<OAuthCredential> {
  callbacks.onProgress?.('Exchanging the authorization code for tokens...')
  const token = await exchangeAuthorizationCode(grant, {
    signal,
    fetch: dependencies.fetch
  })
  return toOauthCredential(token)
}

async function loginWithBrowser(
  callbacks: LoginCallbacks,
  signal: AbortSignal,
  dependencies: LoginDependencies
): Promise<OAuthCredential> {
  const { state, verifier, challenge } = await createAuthorizationSession()
  const startServer = dependencies.startServer ?? startLoopbackServer
  const server = await startServer({ state, signal }).catch(() => undefined)
  const redirectUri = server?.redirectUri ?? DEFAULT_REDIRECT_URI

  let code: string
  try {
    if (signal.aborted) throw new ClaudeAuthError('Claude sign-in was cancelled.')
    const signInLink = buildAuthorizeUrl({ redirectUri, state, challenge })
    callbacks.onAuth({
      url: signInLink,
      instructions:
        'Complete sign-in in your browser. If the browser runs on another machine, paste the final redirect URL here.'
    })

    code = await readBrowserCode(callbacks, signal, server, redirectUri, { state, signInLink })
  } finally {
    server?.close()
  }
  return exchangeCode(callbacks, signal, dependencies, { code, state, verifier, redirectUri })
}

async function loginWithCopyCode(
  callbacks: LoginCallbacks,
  signal: AbortSignal,
  dependencies: LoginDependencies
): Promise<OAuthCredential> {
  const { state, verifier, challenge } = await createAuthorizationSession()
  const redirectUri = CLAUDE_COPY_CODE_REDIRECT_URI
  const signInLink = buildAuthorizeUrl({ redirectUri, state, challenge })

  callbacks.onAuth({
    url: signInLink,
    instructions: 'Complete sign-in, then copy the code Anthropic shows and paste it here.'
  })

  const code = await promptForCode(
    callbacks,
    {
      message: 'Paste the code Anthropic shows after signing in:',
      placeholder: 'code#state'
    },
    signal,
    { state, signInLink }
  )
  return exchangeCode(callbacks, signal, dependencies, { code, state, verifier, redirectUri })
}

export async function login(callbacks: LoginCallbacks, dependencies: LoginDependencies = {}): Promise<OAuthCredential> {
  const signal = callbacks.signal ?? new AbortController().signal
  const method = await waitForPrompt(signal, () =>
    callbacks.onSelect({
      message: `Sign in to Claude. ${BILLING_WARNING}`,
      options: [
        { id: 'browser', label: 'Browser sign-in' },
        { id: 'copy_code', label: 'Copy code (headless)' },
        { id: 'setup_token', label: 'Import setup token from environment' }
      ]
    })
  )
  if (method === undefined) throw new ClaudeAuthError('Login cancelled')

  switch (method) {
    case 'browser':
      return loginWithBrowser(callbacks, signal, dependencies)
    case 'copy_code':
      return loginWithCopyCode(callbacks, signal, dependencies)
    case 'setup_token':
      signal.throwIfAborted()
      return setupTokenCredential(process.env[CLAUDE_CODE_OAUTH_TOKEN_ENV])
    default:
      throw new ClaudeAuthError(`Unknown Claude login method "${method}".`)
  }
}
