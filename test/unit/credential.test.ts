import { describe, expect, it } from 'vitest'

import {
  isSetupTokenCredential,
  SETUP_TOKEN_LIFETIME_MS,
  setupTokenCredential,
  setupTokenRefreshError,
  toOauthCredential
} from '../../src/credential.ts'
import { ClaudeAuthError } from '../../src/oauth.ts'

const ISSUED_AT = 1_000
const ONE_HOUR_MS = 3_600_000
const SHORT_EXPIRY = 301_000
const SETUP_IMPORTED_AT = 10_000

describe('toOAuthCredential', () => {
  it('expires at the server deadline and leaves the early refresh to Pi', () => {
    const credential = toOauthCredential({ access: 'a', refresh: 'r', expiresIn: 3600 }, ISSUED_AT)
    expect(credential).toEqual({
      type: 'oauth',
      access: 'a',
      refresh: 'r',
      expires: ISSUED_AT + ONE_HOUR_MS
    })
  })

  it('does not store a short-lived token as already expired', () => {
    expect(toOauthCredential({ access: 'a', refresh: 'r', expiresIn: 300 }, ISSUED_AT).expires).toBe(SHORT_EXPIRY)
  })
})

describe('setupTokenCredential', () => {
  it('stores a one-year non-refreshable credential', () => {
    const credential = setupTokenCredential(' sk-ant-oat01-token ', SETUP_IMPORTED_AT)
    expect(credential).toEqual({
      type: 'oauth',
      access: 'sk-ant-oat01-token',
      refresh: '',
      expires: SETUP_IMPORTED_AT + SETUP_TOKEN_LIFETIME_MS
    })
    expect(isSetupTokenCredential(credential)).toBe(true)
  })

  it.each(['hunter2', 'sk-ant-api03-key', ''])('rejects the non-Claude value %j', (value) => {
    expect(() => setupTokenCredential(value)).toThrow(/claude setup-token/)
  })

  it.each(['sk-ant-oat01-AAAA\nBBBB', 'sk-ant-oat01-AAAA BBBB', 'sk-ant-oat01-AAAABBBB\u201d'])(
    'rejects the malformed setup token %j without echoing it',
    (value) => {
      expect(() => setupTokenCredential(value)).toThrow(ClaudeAuthError)
      expect(() => setupTokenCredential(value)).not.toThrow(/AAAA/)
    }
  )

  it('explains that a setup token cannot be refreshed', () => {
    expect(setupTokenRefreshError().message).toMatch(/cannot be refreshed/)
  })
})
