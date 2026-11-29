import type { OAuthCredential } from '@earendil-works/pi-ai'

import { ClaudeAuthError } from './http.ts'
import { CLAUDE_PROVIDER_ID, CLAUDE_TOKEN_PREFIX, type RefreshableTokenPayload } from './oauth.ts'

export const CLAUDE_CODE_OAUTH_TOKEN_ENV = 'CLAUDE_CODE_OAUTH_TOKEN'

const SECOND_MS = 1_000
const SECONDS_PER_DAY = 86_400
const SETUP_TOKEN_DAYS = 365

export const SETUP_TOKEN_LIFETIME_MS = SETUP_TOKEN_DAYS * SECONDS_PER_DAY * SECOND_MS

const OAUTH_TOKEN_PATTERN = new RegExp(`^${CLAUDE_TOKEN_PREFIX}[A-Za-z0-9_-]+$`)

/** Stores the server's own deadline: Pi refreshes at least five minutes before `expires`. */
export function toOauthCredential(token: RefreshableTokenPayload, now = Date.now()): OAuthCredential {
  return {
    type: 'oauth',
    access: token.access,
    refresh: token.refresh,
    expires: now + token.expiresIn * SECOND_MS
  }
}

export function parseClaudeOauthToken(value: string | undefined): string | undefined {
  const token = value?.trim()
  return token !== undefined && OAUTH_TOKEN_PATTERN.test(token) ? token : undefined
}

export function setupTokenCredential(token: string | undefined, now = Date.now()): OAuthCredential {
  if (!token?.trim()) {
    throw new ClaudeAuthError(
      `Set ${CLAUDE_CODE_OAUTH_TOKEN_ENV} to a token from \`claude setup-token\` before starting Pi.`
    )
  }
  const access = parseClaudeOauthToken(token)
  if (!access) {
    throw new ClaudeAuthError(
      `${CLAUDE_CODE_OAUTH_TOKEN_ENV} is set, but it is not a single-line ${CLAUDE_TOKEN_PREFIX} token from \`claude setup-token\`. Fix the value and restart Pi.`
    )
  }
  return { type: 'oauth', access, refresh: '', expires: now + SETUP_TOKEN_LIFETIME_MS }
}

export function isSetupTokenCredential(credential: Pick<OAuthCredential, 'refresh'>): boolean {
  return credential.refresh.length === 0
}

export function setupTokenRefreshError(): ClaudeAuthError {
  return new ClaudeAuthError(
    `This Claude token cannot be refreshed. Set ${CLAUDE_CODE_OAUTH_TOKEN_ENV} to a new setup token, restart Pi and run /login ${CLAUDE_PROVIDER_ID} to import it.`
  )
}
