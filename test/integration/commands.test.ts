import { ModelsError } from '@earendil-works/pi-ai/models'
import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all'
import { describe, expect, it, vi } from 'vitest'

import {
  type CommandContext,
  type CommandHost,
  registerClaudeCommand,
  statusCard,
  usageCard
} from '../../src/commands.ts'
import { ClaudeAuthError } from '../../src/http.ts'
import { type CardData, CLAUDE_CARD_TYPE } from '../../src/ui.ts'
import { parseUsage } from '../../src/usage.ts'

type Notification = { message: string; level: string }
type Command = Parameters<CommandHost['registerCommand']>[1]

interface CtxOverrides {
  readonly accessToken?: string | undefined
  readonly authHeaders?: Record<string, string>
  readonly authError?: Error
  readonly model?: CommandContext['model']
}

const HAS_UI = 'hasUI'
const FIVE_HOUR = 'five_hour'
const AUTHORIZATION = 'Authorization'
const CARD_TIMESTAMP = 5
const CATALOG = getBuiltinModels('anthropic').slice(0, 2)

function harness() {
  const cards: CardData[] = []
  const commands: Command[] = []

  const host: CommandHost = {
    appendEntry: (type, data) => {
      if (type !== CLAUDE_CARD_TYPE) throw new Error(`Unexpected card type: ${type}`)
      cards.push(data)
    },
    registerCommand: (_name, options) => {
      commands.push(options)
    }
  }

  registerClaudeCommand(host)
  const [command] = commands
  if (!command) throw new Error('command was not registered')

  const notifications: Notification[] = []
  return { cards, notifications, command }
}

function context(notifications: Notification[], overrides: CtxOverrides = {}): CommandContext {
  return {
    [HAS_UI]: true,
    modelRegistry: {
      getProviderAuthStatus: () => ({ configured: true, source: 'stored' }),
      getAll: () => CATALOG,
      getProviderAuth: async () => {
        if (overrides.authError) throw overrides.authError
        const apiKey = 'accessToken' in overrides ? overrides.accessToken : 'sk-ant-oat01-token'
        const headers = overrides.authHeaders
        return apiKey || headers ? { auth: { ...(apiKey && { apiKey }), ...(headers && { headers }) } } : undefined
      }
    },
    model: overrides.model,
    ui: {
      notify: (message, level = 'info') => {
        notifications.push({ message, level })
      },
      setStatus: vi.fn()
    }
  }
}

describe('statusCard', () => {
  it('shows the saved sign-in and the active model', () => {
    const card = statusCard(
      {
        configured: true,
        source: 'stored',
        envToken: false,
        modelCount: 18,
        activeModel: 'claude-opus-5-5'
      },
      1
    )

    expect(card.title).toBe('Anthropic')
    expect(card.lines.map((line) => line.text)).toEqual([
      'Anthropic configured via saved credential',
      '18 Anthropic models in the catalog',
      'Active model: claude-opus-5-5'
    ])
    expect(card.timestamp).toBe(1)
  })

  it('tells a signed-out user how to sign in', () => {
    const card = statusCard({ configured: false, envToken: false, modelCount: 18 })
    expect(card.lines[0]).toEqual({ text: 'Anthropic not configured', tone: 'warning' })
    expect(card.lines.at(-1)?.text).toBe('Run /login anthropic to sign in with a Claude subscription')
  })

  it('explains that the environment token could not be used', () => {
    const card = statusCard({ configured: false, envToken: true, modelCount: 18 })
    expect(card.lines.at(-1)?.text).toBe(
      'CLAUDE_CODE_OAUTH_TOKEN is available for explicit import via /login anthropic'
    )
  })

  it('labels a key or command configured in models.json', () => {
    const headlines = (['models_json_key', 'models_json_command'] as const).map(
      (source) => statusCard({ configured: true, source, envToken: false, modelCount: 1 }).lines[0]?.text
    )

    expect(headlines).toEqual([
      'Anthropic configured via models.json key',
      'Anthropic configured via models.json command'
    ])
  })
})

describe('usageCard', () => {
  it('turns a report into card lines', () => {
    const card = usageCard(parseUsage({ [FIVE_HOUR]: { utilization: 12 } }), CARD_TIMESTAMP)
    expect(card.title).toBe('Anthropic usage')
    expect(card.lines).toEqual([{ text: '5-hour window: 12%', tone: 'muted' }])
    expect(card.timestamp).toBe(CARD_TIMESTAMP)
  })
})

it('appends a status card by default', async () => {
  const { cards, notifications, command } = harness()
  await command.handler('', context(notifications))

  expect(cards).toHaveLength(1)
  expect(cards[0]?.lines.map((line) => line.text)).toContain('2 Anthropic models in the catalog')
})

it('shows the active model only when Anthropic is selected', async () => {
  const { cards, notifications, command } = harness()
  await command.handler('status', context(notifications, { model: getBuiltinModels('anthropic')[0] }))
  await command.handler('status', context(notifications, { model: getBuiltinModels('openai')[0] }))
  expect(cards[0]?.lines.some((line) => line.text.startsWith('Active model'))).toBe(true)
  expect(cards[1]?.lines.some((line) => line.text.startsWith('Active model'))).toBe(false)
})

it('shows usage from the stored token', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ [FIVE_HOUR]: { utilization: 30 } }))
  const { cards, notifications, command } = harness()
  await command.handler('usage', context(notifications))

  expect(cards).toHaveLength(1)
  expect(cards[0]?.lines).toEqual([{ text: '5-hour window: 30%', tone: 'muted' }])
})

it.each([
  ['API key', { accessToken: 'sk-ant-api03-ordinary' }, /OAuth or setup token/],
  ['raw Bearer', { accessToken: undefined, authHeaders: { [AUTHORIZATION]: 'Bearer fixture' } }, /No Claude sign-in/]
] as const)('rejects a %s credential before usage lookup', async (_name, auth, message) => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected usage lookup'))
  const { cards, notifications, command } = harness()
  await command.handler('usage', context(notifications, auth))
  expect(cards).toHaveLength(0)
  expect(notifications.at(-1)?.message).toMatch(message)
  expect(fetch).not.toHaveBeenCalled()
})

it('asks for a sign-in before usage without a token', async () => {
  const { cards, notifications, command } = harness()
  await command.handler('usage', context(notifications, { accessToken: undefined }))

  expect(cards).toHaveLength(0)
  expect(notifications.at(-1)).toEqual({
    message: 'No Claude sign-in found. Run /login anthropic first.',
    level: 'warning'
  })
})

it('reports why the saved sign-in could not be used', async () => {
  const authError = new Error('OAuth refresh failed for claude', {
    cause: new Error('This Claude token cannot be refreshed.\u001b[0m')
  })
  const { cards, notifications, command } = harness()
  await command.handler('usage', context(notifications, { authError }))

  expect(cards).toHaveLength(0)
  expect(notifications.at(-1)).toEqual({
    message: 'OAuth refresh failed for claude: This Claude token cannot be refreshed.',
    level: 'error'
  })
})

it('states a refresh failure once when Pi already folds the cause into the message', async () => {
  const authError = new ModelsError('oauth', 'OAuth refresh failed for claude', {
    cause: new Error('This Claude token cannot be refreshed.')
  })
  const { notifications, command } = harness()
  await command.handler('usage', context(notifications, { authError }))

  expect(notifications.at(-1)).toEqual({
    message: 'OAuth refresh failed for claude: This Claude token cannot be refreshed.',
    level: 'error'
  })
})

it('states each message once when the folded cause has its own cause', async () => {
  const url = 'https://platform.claude.com/v1/oauth/token'
  const authError = new ModelsError('oauth', 'OAuth refresh failed for claude', {
    cause: new ClaudeAuthError(`Could not reach ${url}.`, {
      cause: new TypeError('fetch failed', { cause: new Error('bad port') })
    })
  })
  const { notifications, command } = harness()
  await command.handler('usage', context(notifications, { authError }))

  expect(notifications.at(-1)).toEqual({
    message: `OAuth refresh failed for claude: Could not reach ${url}.: fetch failed: bad port`,
    level: 'error'
  })
})

it('reports usage failures', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({}, { status: 401 }))
  const { cards, notifications, command } = harness()
  await command.handler('usage', context(notifications))

  expect(cards).toHaveLength(0)
  expect(notifications.at(-1)?.level).toBe('error')
  expect(notifications.at(-1)?.message).toMatch(/\/login anthropic/)
})

it('points login and logout at the built-in commands', async () => {
  const { command, notifications } = harness()
  await command.handler('login', context(notifications))
  await command.handler('logout', context(notifications))

  expect(notifications.map((entry) => entry.message)).toEqual([
    'Run /login anthropic, then choose a Claude sign-in method.',
    'Run /logout, then choose Anthropic.'
  ])
})

it('rejects an unknown subcommand', async () => {
  const { command, notifications } = harness()
  await command.handler('bogus', context(notifications))
  expect(notifications.at(-1)?.level).toBe('error')
})

it('persists status and usage cards without calling an unavailable UI', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ [FIVE_HOUR]: { utilization: 30 } }))
  const { cards, notifications, command } = harness()
  const ctx = {
    ...context(notifications),
    [HAS_UI]: false,
    ui: { notify: vi.fn(), setStatus: vi.fn() }
  }

  await command.handler('status', ctx)
  await command.handler('usage', ctx)

  expect(cards.map((card) => card.title)).toEqual(['Anthropic', 'Anthropic usage'])
  expect(cards[1]?.lines).toEqual([{ text: '5-hour window: 30%', tone: 'muted' }])
  expect(ctx.ui.notify).not.toHaveBeenCalled()
  expect(ctx.ui.setStatus).not.toHaveBeenCalled()
})

it('does not call an unavailable UI for hints or usage failures', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({}, { status: 401 }))
  const { cards, notifications, command } = harness()
  const ui = { notify: vi.fn(), setStatus: vi.fn() }
  const ctx = { ...context(notifications), [HAS_UI]: false, ui }

  await command.handler('login', ctx)
  await command.handler('logout', ctx)
  await expect(command.handler('bogus', ctx)).rejects.toThrow('Unknown /claude subcommand "bogus"')
  await expect(command.handler('usage', ctx)).rejects.toThrow(/\/login anthropic/)
  const noSignIn = await command
    .handler('usage', {
      ...context(notifications, { accessToken: undefined }),
      [HAS_UI]: false,
      ui
    })
    .then(
      () => undefined,
      (error: unknown) => error
    )
  expect(noSignIn).toBeInstanceOf(Error)
  expect(noSignIn).toMatchObject({ message: 'No Claude sign-in found. Run /login anthropic first.' })
  expect(noSignIn).not.toHaveProperty('cause')
  await expect(
    command.handler('usage', {
      ...context(notifications, { authError: new Error('refresh failed', { cause: new Error('offline') }) }),
      [HAS_UI]: false,
      ui
    })
  ).rejects.toThrow('refresh failed: offline')

  expect(cards).toHaveLength(0)
  expect(ui.notify).not.toHaveBeenCalled()
  expect(ui.setStatus).not.toHaveBeenCalled()
})

it('completes subcommands by prefix', () => {
  const { command } = harness()
  expect(command.getArgumentCompletions?.('lo')).toMatchObject([{ value: 'login' }, { value: 'logout' }])
  expect(command.getArgumentCompletions?.('zzz')).toBeNull()
})
