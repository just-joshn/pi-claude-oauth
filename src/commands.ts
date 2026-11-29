import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent'

import { CLAUDE_CODE_OAUTH_TOKEN_ENV, parseClaudeOauthToken } from './credential.ts'
import { CLAUDE_PROVIDER_ID, CLAUDE_PROVIDER_NAME } from './oauth.ts'
import { terminalText } from './terminal-text.ts'
import { CLAUDE_CARD_TYPE, type CardData, type CardLine } from './ui.ts'
import { fetchUsage, formatUsage, type UsageReport } from './usage.ts'

export interface CommandContext extends Readonly<Pick<ExtensionCommandContext, 'hasUI' | 'model'>> {
  readonly modelRegistry: Pick<
    ExtensionCommandContext['modelRegistry'],
    'getProviderAuthStatus' | 'getAll' | 'getProviderAuth'
  >
  readonly ui: Pick<ExtensionCommandContext['ui'], 'notify' | 'setStatus'>
}

type PiCommand = Parameters<ExtensionAPI['registerCommand']>[1]
interface CommandOptions extends Omit<PiCommand, 'handler'> {
  handler(args: string, ctx: CommandContext): Promise<void>
}

export interface CommandHost {
  registerCommand(name: string, options: CommandOptions): void
  appendEntry(customType: string, data: CardData): void
}

const SUBCOMMANDS = {
  status: 'Show sign-in status and available models',
  usage: 'Show subscription usage windows',
  login: 'How to sign in',
  logout: 'How to remove the saved sign-in'
}

interface StatusInput {
  readonly configured: boolean
  readonly source?: AuthSource | undefined
  readonly envToken: boolean
  readonly modelCount: number
  readonly activeModel?: string | undefined
}

type AuthSource = NonNullable<ReturnType<CommandContext['modelRegistry']['getProviderAuthStatus']>['source']>

const MODELS_JSON_KEY = 'models_json_key'
const MODELS_JSON_COMMAND = 'models_json_command'
const SOURCE_LABELS: Readonly<Record<AuthSource, string>> = {
  stored: 'saved credential',
  environment: 'environment token',
  runtime: 'runtime key',
  fallback: 'extension key',
  [MODELS_JSON_KEY]: 'models.json key',
  [MODELS_JSON_COMMAND]: 'models.json command'
}

export function statusCard(input: StatusInput, now = Date.now()): CardData {
  const source = input.source ? SOURCE_LABELS[input.source] : undefined
  const lines: CardLine[] = [
    {
      text: input.configured ? `Anthropic configured via ${source ?? 'credential'}` : 'Anthropic not configured',
      tone: input.configured ? 'success' : 'warning'
    },
    { text: `${input.modelCount} ${CLAUDE_PROVIDER_NAME} models in the catalog`, tone: 'muted' }
  ]

  if (input.activeModel) lines.push({ text: `Active model: ${input.activeModel}`, tone: 'accent' })
  if (!input.configured) {
    lines.push({
      text: input.envToken
        ? `${CLAUDE_CODE_OAUTH_TOKEN_ENV} is available for explicit import via /login ${CLAUDE_PROVIDER_ID}`
        : `Run /login ${CLAUDE_PROVIDER_ID} to sign in with a Claude subscription`,
      tone: 'dim'
    })
  }

  return { title: CLAUDE_PROVIDER_NAME, lines, timestamp: now }
}

export function usageCard(report: UsageReport, now = Date.now()): CardData {
  return {
    title: `${CLAUDE_PROVIDER_NAME} usage`,
    lines: formatUsage(report).map((text) => ({ text, tone: 'muted' })),
    timestamp: now
  }
}

function describeError(error: unknown): string {
  let text = ''
  let current: unknown = error
  do {
    const message = terminalText(current instanceof Error ? current.message : String(current))
    if (!text.includes(message)) {
      text = text ? `${text}: ${message}` : message
    }
    current = current instanceof Error ? current.cause : undefined
  } while (current !== undefined)
  return text
}

function reportOrThrow(
  ui: CommandContext['ui'] | undefined,
  message: string,
  level: 'warning' | 'error',
  cause?: unknown
): void {
  if (!ui) throw new Error(message, cause !== undefined ? { cause } : undefined)
  ui.notify(message, level)
}

function showStatus(pi: CommandHost, ctx: CommandContext): void {
  const status = ctx.modelRegistry.getProviderAuthStatus(CLAUDE_PROVIDER_ID)
  pi.appendEntry(
    CLAUDE_CARD_TYPE,
    statusCard({
      configured: status.configured,
      source: status.source,
      envToken: Boolean(process.env[CLAUDE_CODE_OAUTH_TOKEN_ENV]),
      modelCount: ctx.modelRegistry.getAll().filter((model) => model.provider === CLAUDE_PROVIDER_ID).length,
      activeModel: ctx.model?.provider === CLAUDE_PROVIDER_ID ? ctx.model.id : undefined
    })
  )
}

type UsageOutcome =
  | { readonly ok: true; readonly card: CardData }
  | { readonly ok: false; readonly level: 'warning' | 'error'; readonly message: string; readonly cause?: unknown }

async function loadUsage(registry: CommandContext['modelRegistry']): Promise<UsageOutcome> {
  try {
    // `getApiKeyForProvider` swallows refresh errors and would report "not signed in".
    const accessToken = (await registry.getProviderAuth(CLAUDE_PROVIDER_ID))?.auth.apiKey
    if (!accessToken) {
      return {
        ok: false,
        level: 'warning',
        message: `No Claude sign-in found. Run /login ${CLAUDE_PROVIDER_ID} first.`
      }
    }

    const token = parseClaudeOauthToken(accessToken)
    if (!token) {
      return {
        ok: false,
        level: 'error',
        message: 'Claude usage requires an Anthropic OAuth or setup token, not an API key or raw Bearer token.'
      }
    }

    return { ok: true, card: usageCard(await fetchUsage(token)) }
  } catch (error) {
    return { ok: false, level: 'error', message: describeError(error), cause: error }
  }
}

async function showUsage(
  pi: CommandHost,
  registry: CommandContext['modelRegistry'],
  ui: CommandContext['ui'] | undefined
): Promise<void> {
  ui?.setStatus('claude-usage', 'Fetching Claude usage...')
  try {
    const outcome = await loadUsage(registry)
    if (outcome.ok) pi.appendEntry(CLAUDE_CARD_TYPE, outcome.card)
    else reportOrThrow(ui, outcome.message, outcome.level, outcome.cause)
  } finally {
    ui?.setStatus('claude-usage', undefined)
  }
}

export function registerClaudeCommand(pi: CommandHost): void {
  pi.registerCommand('claude', {
    description: 'Claude subscription sign-in status and usage',
    getArgumentCompletions: (prefix) => {
      const matches = Object.entries(SUBCOMMANDS)
        .filter(([value]) => value.startsWith(prefix))
        .map(([value, description]) => ({ value, label: value, description }))
      return matches.length > 0 ? matches : null
    },
    handler: async (args, ctx) => {
      const [first] = args.trim().split(/\s+/)
      const subcommand = first || 'status'
      const ui = ctx.hasUI ? ctx.ui : undefined

      switch (subcommand) {
        case 'status':
          showStatus(pi, ctx)
          return
        case 'usage':
          await showUsage(pi, ctx.modelRegistry, ui)
          return
        case 'login':
          ui?.notify(`Run /login ${CLAUDE_PROVIDER_ID}, then choose a Claude sign-in method.`, 'info')
          return
        case 'logout':
          ui?.notify(`Run /logout, then choose ${CLAUDE_PROVIDER_NAME}.`, 'info')
          return
        default:
          reportOrThrow(
            ui,
            `Unknown /claude subcommand "${terminalText(subcommand)}". Use status, usage, login, or logout.`,
            'error'
          )
      }
    }
  })
}
