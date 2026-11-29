import type { CustomEntry, EntryRenderOptions } from '@earendil-works/pi-coding-agent'
import { Box, Text } from '@earendil-works/pi-tui'

export const CLAUDE_CARD_TYPE = 'claude-card'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const CARD_TONES = ['accent', 'success', 'warning', 'error', 'dim', 'muted'] as const
export type CardTone = (typeof CARD_TONES)[number]

export interface CardLine {
  readonly text: string
  readonly tone?: CardTone
}

export interface CardData {
  readonly title: string
  readonly lines: readonly CardLine[]
  readonly timestamp: number
}

function isRenderableCard(value: unknown): value is Pick<CardData, 'title' | 'lines'> {
  return (
    isRecord(value) &&
    typeof value.title === 'string' &&
    Array.isArray(value.lines) &&
    value.lines.every(
      (line: unknown) =>
        isRecord(line) &&
        typeof line.text === 'string' &&
        (line.tone === undefined || CARD_TONES.some((tone) => tone === line.tone))
    )
  )
}

export interface CardTheme {
  bold(text: string): string
  fg(color: CardTone, text: string): string
  bg(color: 'customMessageBg', text: string): string
}

export function renderClaudeCard(
  { data }: Pick<CustomEntry, 'data'>,
  _options: EntryRenderOptions,
  theme: CardTheme
): Box {
  const box = new Box(1, 1, (text) => theme.bg('customMessageBg', text))

  if (!isRenderableCard(data)) {
    box.addChild(new Text(theme.fg('dim', 'Claude status unavailable'), 0, 0))
    return box
  }

  box.addChild(new Text(theme.bold(data.title), 0, 0))
  for (const line of data.lines) {
    box.addChild(new Text(line.tone ? theme.fg(line.tone, line.text) : line.text, 0, 0))
  }
  return box
}
