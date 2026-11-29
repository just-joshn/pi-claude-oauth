import type { ProviderConfig } from '@earendil-works/pi-coding-agent'

import {
  isSetupTokenCredential,
  parseClaudeOauthToken,
  setupTokenRefreshError,
  toOauthCredential
} from './credential.ts'
import { ClaudeAuthError } from './http.ts'
import { login } from './login.ts'
import { CLAUDE_PROVIDER_ID, refreshAccessToken } from './oauth.ts'

export function claudeOauth(): NonNullable<ProviderConfig['oauth']> {
  return {
    name: 'Claude (Pro/Max/Ultra)',
    isSubscription: true,
    login: (callbacks) => login(callbacks),
    async refreshToken(credentials, signal) {
      if (isSetupTokenCredential(credentials)) throw setupTokenRefreshError()
      const token = await refreshAccessToken(credentials.refresh, { signal })
      return toOauthCredential({ ...token, refresh: token.refresh ?? credentials.refresh })
    },
    getApiKey(credentials) {
      if (!isSetupTokenCredential(credentials)) return credentials.access
      const token = parseClaudeOauthToken(credentials.access)
      if (!token)
        throw new ClaudeAuthError(
          `The saved Claude setup token is malformed. Run /login ${CLAUDE_PROVIDER_ID} to sign in again or save a valid token from \`claude setup-token\`.`
        )
      return token
    }
  }
}
