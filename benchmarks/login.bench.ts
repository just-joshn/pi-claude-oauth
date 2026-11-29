import invariant from 'node:assert/strict'
import { performance } from 'node:perf_hooks'

import type { ProviderAuthInteraction } from '@earendil-works/pi-ai'

import { login } from '../src/login.ts'
import { CLAUDE_TOKEN_URL } from '../src/oauth.ts'

const WARMUP_LOGINS = 50
const SAMPLE_LOGINS = 500
const ACCESS = 'synthetic-access'
const REFRESH = 'synthetic-refresh'
const MEDIAN = 50
const P95 = 95
const P99 = 99
const PERCENTILES = [MEDIAN, P95, P99]
const PERCENT = 100
const DECIMAL_PLACES = 3
const ONE_HOUR_SECONDS = 3_600
const TOKEN_RESPONSE = Object.fromEntries([
  ['access_token', ACCESS],
  ['refresh_token', REFRESH],
  ['expires_in', ONE_HOUR_SECONDS]
])

const scenarios = [
  { name: 'copy code', pastes: ['fixture-code'] },
  { name: 'invalid paste retries', pastes: ['wrong-code#other-state', '/callback?scope=user', 'fixture-code'] }
]

for (const scenario of scenarios) {
  const samples: number[] = []
  for (let iteration = 0; iteration < WARMUP_LOGINS + SAMPLE_LOGINS; iteration++) {
    let prompts = 0
    let exchanges = 0
    let attemptedCallback = false
    const interaction: ProviderAuthInteraction = {
      signal: new AbortController().signal,
      notify: () => undefined,
      prompt: async (prompt) => {
        prompts++
        if (prompt.type === 'select') return 'copy_code'
        invariant.equal(prompt.type, 'manual_code')
        const paste = scenario.pastes[prompts - 2]
        invariant.ok(paste !== undefined, 'Unexpected extra prompt')
        return paste
      }
    }
    const started = performance.now()
    const credential = await login(interaction, {
      startServer: async () => {
        attemptedCallback = true
        throw new Error('The benchmark does not open a callback server')
      },
      fetch: async (url, init) => {
        exchanges++
        invariant.equal(url, CLAUDE_TOKEN_URL)
        invariant.ok(typeof init.body === 'string')
        const grant: unknown = JSON.parse(init.body)
        invariant.ok(grant && typeof grant === 'object' && 'code' in grant)
        invariant.equal(grant.code, 'fixture-code')
        return Response.json(TOKEN_RESPONSE)
      }
    })
    const elapsedMs = performance.now() - started
    invariant.equal(attemptedCallback, false)
    invariant.equal(prompts, scenario.pastes.length + 1)
    invariant.equal(exchanges, 1)
    invariant.equal(credential.type, 'oauth')
    invariant.equal(credential.access, ACCESS)
    invariant.equal(credential.refresh, REFRESH)
    if (iteration >= WARMUP_LOGINS) samples.push(elapsedMs)
  }
  samples.sort((a, b) => a - b)
  const percentiles = PERCENTILES.map((percentile) => {
    const ms = samples[Math.ceil((samples.length * percentile) / PERCENT) - 1]
    invariant.ok(ms !== undefined)
    return `p${percentile} ${ms.toFixed(DECIMAL_PLACES)} ms/login`
  })
  process.stdout.write(
    `${scenario.name}: ${SAMPLE_LOGINS} logins, ${WARMUP_LOGINS} warmups; ${percentiles.join(', ')}\n`
  )
}
