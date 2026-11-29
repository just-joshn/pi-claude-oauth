import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import messages from '../fixtures/anthropic-messages.json' with { type: 'json' }

const CLI = fileURLToPath(
  new URL('../../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js', import.meta.url)
)
const EXTENSION = fileURLToPath(new URL('../../src/index.ts', import.meta.url))
const FETCH_GUARD = new URL('../fixtures/loopback-fetch.ts', import.meta.url).href
const MODEL = 'claude-sonnet-4-6'
const PROMPT = 'Send the fixture reply.'
const REPLY = 'Fixture response from the native stream.'
const OAUTH_BETA = 'oauth-2025-04-20'
const API_KEY = 'offline-key-fixture'
const OAUTH_TOKEN = 'sk-ant-oat-offline-fixture'
const HTTP_OK = 200
const PROVIDER_TIMEOUT_MS = 4_000
const CHILD_TIMEOUT_MS = 12_000
const MAX_OUTPUT_BYTES = 65_536
const TEST_TIMEOUT_MS = 15_000
const run = promisify(execFile)

const EVENTS = messages.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')

const PI_ARGS = [
  '--import',
  FETCH_GUARD,
  CLI,
  '--offline',
  '--no-approve',
  '--no-extensions',
  '--no-skills',
  '--no-prompt-templates',
  '--no-themes',
  '--no-context-files',
  '--no-tools',
  '--no-session',
  '-e',
  EXTENSION,
  '--model',
  `anthropic/${MODEL}`,
  '--thinking',
  'off',
  '--system-prompt',
  'Offline test.',
  '--print',
  PROMPT
]

async function runPi(dir: string, origin: string, auth: readonly [string, string]) {
  await Promise.all([
    writeFile(join(dir, 'models.json'), JSON.stringify({ providers: { anthropic: { baseUrl: origin } } })),
    writeFile(
      join(dir, 'settings.json'),
      JSON.stringify({
        cacheWarming: 'off',
        retry: { enabled: false, provider: { maxRetries: 0, timeoutMs: PROVIDER_TIMEOUT_MS } }
      })
    )
  ])
  const child = run(process.execPath, PI_ARGS, {
    cwd: dir,
    env: Object.fromEntries([
      ['PATH', process.env.PATH],
      ['SystemRoot', process.env.SystemRoot],
      ['HOME', dir],
      ['USERPROFILE', dir],
      ['TEMP', dir],
      ['TMP', dir],
      ['TMPDIR', dir],
      ['PI_CODING_AGENT_DIR', dir],
      ['PI_TEST_ORIGIN', origin],
      auth
    ]),
    timeout: CHILD_TIMEOUT_MS,
    maxBuffer: MAX_OUTPUT_BYTES
  })
  child.child.stdin?.end()
  return child
}

const cases = [
  { method: 'API key', auth: ['ANTHROPIC_API_KEY', API_KEY], oauth: false },
  { method: 'OAuth', auth: ['ANTHROPIC_OAUTH_TOKEN', OAUTH_TOKEN], oauth: true }
] as const

it.each(cases)(
  'streams through native Anthropic Messages with $method auth',
  { timeout: TEST_TIMEOUT_MS },
  async ({ auth, oauth }) => {
    const dir = await mkdtemp(join(tmpdir(), 'pi-claude-e2e-'))
    const received: { method: string | undefined; url: string | undefined; headers: IncomingHttpHeaders }[] = []
    const server = createServer({ requestTimeout: PROVIDER_TIMEOUT_MS }, (request, response) => {
      received.push({ method: request.method, url: request.url, headers: request.headers })
      request.resume()
      response.writeHead(HTTP_OK, { 'content-type': 'text/event-stream' }).end(EVENTS)
    })

    try {
      const listening = once(server, 'listening')
      server.listen(0, '127.0.0.1')
      await listening
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Expected a TCP address')

      const { stdout, stderr } = await runPi(dir, `http://127.0.0.1:${address.port}`, auth)
      expect(stdout.trim()).toBe(REPLY)
      expect(stderr).toBe('')
      expect(received).toHaveLength(1)
      const [request] = received
      expect(request).toMatchObject({ method: 'POST', url: /^\/v1\/messages(?:\?|$)/ })
      expect(request?.headers['x-api-key']).toBe(oauth ? undefined : API_KEY)
      expect(request?.headers.authorization).toBe(oauth ? `Bearer ${OAUTH_TOKEN}` : undefined)
      const beta = request?.headers['anthropic-beta']
      const hasOauthBeta = typeof beta === 'string' && beta.split(',').includes(OAUTH_BETA)
      expect(hasOauthBeta).toBe(oauth)
    } finally {
      server.closeAllConnections()
      await server[Symbol.asyncDispose]()
      await rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  }
)
