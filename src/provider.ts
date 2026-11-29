import type { OAuthCredentials, OAuthLoginCallbacks } from '@earendil-works/pi-ai'
import type { ProviderConfig } from '@earendil-works/pi-coding-agent'

import { isSetupTokenCredential, parseSetupToken, setupTokenRefreshError, toOauthCredential } from './credential.ts'
import { type ClaudeLoginInteraction, login } from './login.ts'
import { ClaudeAuthError, refreshAccessToken } from './oauth.ts'

export const CLAUDE_PROVIDER_ID = 'anthropic'
export const CLAUDE_PROVIDER_NAME = 'Anthropic'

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

function interactionFor(callbacks: OAuthLoginCallbacks): ClaudeLoginInteraction {
  const signal = callbacks.signal ?? new AbortController().signal
  return {
    signal,
    async prompt(prompt) {
      switch (prompt.type) {
        case 'select': {
          const result = await waitForPrompt(signal, () =>
            callbacks.onSelect({
              message: prompt.message,
              options: prompt.options.map(({ id, label }) => ({ id, label }))
            })
          )
          if (result === undefined) throw new ClaudeAuthError('Login cancelled')
          return result
        }
        case 'manual_code':
          return waitForPrompt(prompt.signal, () =>
            callbacks.onPrompt({ message: prompt.message, placeholder: prompt.placeholder })
          )
        default: {
          const exhaustive: never = prompt
          return exhaustive
        }
      }
    },
    notify(event) {
      switch (event.type) {
        case 'auth_url':
          callbacks.onAuth({ url: event.url, instructions: event.instructions })
          return
        case 'progress':
        case 'info':
          callbacks.onProgress?.(event.message)
          return
        default: {
          const exhaustive: never = event
          return exhaustive
        }
      }
    }
  }
}

export function claudeOauth(): NonNullable<ProviderConfig['oauth']> {
  return {
    name: 'Claude (Pro/Max/Ultra)',
    isSubscription: true,
    login: (callbacks) => login(interactionFor(callbacks)),
    async refreshToken(credentials: OAuthCredentials, signal: AbortSignal): Promise<OAuthCredentials> {
      if (isSetupTokenCredential(credentials)) throw setupTokenRefreshError()
      const token = await refreshAccessToken(credentials.refresh, { signal })
      return toOauthCredential({ ...token, refresh: token.refresh ?? credentials.refresh })
    },
    getApiKey(credentials) {
      if (!isSetupTokenCredential(credentials)) return credentials.access
      const token = parseSetupToken(credentials.access)
      if (!token)
        throw new ClaudeAuthError(
          'The saved Claude setup token is malformed. Run /login anthropic to sign in again or save a valid token from `claude setup-token`.'
        )
      return token
    }
  }
}
