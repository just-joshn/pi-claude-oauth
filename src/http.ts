const MAX_RESPONSE_KIB = 256
const BYTES_PER_KIB = 1_024
const MAX_RESPONSE_BYTES = MAX_RESPONSE_KIB * BYTES_PER_KIB

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>

export class ClaudeAuthError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'ClaudeAuthError'
  }
}

class OversizedResponseError extends ClaudeAuthError {}

interface RequestOptions {
  readonly signal?: AbortSignal
  readonly fetch?: FetchLike | undefined
  readonly timeoutMs: number
  readonly includeErrorBody?: boolean
  readonly cancelMessage?: string
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isTimeout = (signal: AbortSignal): boolean =>
  signal.reason instanceof Error && signal.reason.name === 'TimeoutError'

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

async function readResponseText(response: Response): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let bytes = 0
  let text = ''
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) return text + decoder.decode()
      bytes += chunk.value.byteLength
      if (bytes > MAX_RESPONSE_BYTES) {
        void reader.cancel().catch(() => undefined)
        throw new OversizedResponseError('Claude response was too large.')
      }
      text += decoder.decode(chunk.value, { stream: true })
    }
  } finally {
    reader.releaseLock()
  }
}

export async function fetchJsonWithDeadline(
  url: string,
  init: RequestInit,
  options: RequestOptions
): Promise<{ ok: boolean; status: number; payload: unknown }> {
  const deadline = AbortSignal.timeout(options.timeoutMs)
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline
  try {
    const response = await (options.fetch ?? fetch)(url, { ...init, signal })
    if (!response.ok && !options.includeErrorBody) {
      void response.body?.cancel().catch(() => undefined)
      return { ok: false, status: response.status, payload: undefined }
    }
    return { ok: response.ok, status: response.status, payload: parseJson(await readResponseText(response)) }
  } catch (error) {
    if (error instanceof OversizedResponseError) throw error
    if (!signal.aborted) throw new ClaudeAuthError(`Could not reach ${url}.`, { cause: error })
    // Pi bounds a refresh with `AbortSignal.timeout`, so an aborted caller signal is not always a user cancel.
    if (isTimeout(signal)) {
      throw new ClaudeAuthError(`Claude did not answer ${url} in time. Try again.`, {
        cause: error
      })
    }
    throw new ClaudeAuthError(options.cancelMessage ?? 'Claude request was cancelled.', { cause: error })
  }
}
