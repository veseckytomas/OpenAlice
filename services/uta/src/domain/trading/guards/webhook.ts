import type { OperationGuard, GuardContext } from './types.js'

const DEFAULT_TIMEOUT_MS = 5_000
/** Largest delay AbortSignal.timeout accepts. */
const MAX_TIMEOUT_MS = 2 ** 32 - 1

export class WebhookGuard implements OperationGuard {
  readonly name = 'webhook'
  private url: string
  private timeoutMs: number

  constructor(options: Record<string, unknown>) {
    const url = typeof options.url === 'string' ? URL.parse(options.url) : null
    if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
      throw new Error('webhook guard requires an http(s) "url" in options')
    }
    const timeoutMs = Number(options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
      throw new Error(`webhook guard requires an integer "timeoutMs" between 1 and ${MAX_TIMEOUT_MS} in options`)
    }
    this.url = url.href
    this.timeoutMs = timeoutMs
  }

  async check(ctx: GuardContext): Promise<string | null> {
    let res: Response
    let text: string
    try {
      res = await fetch(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(ctx),
        signal: AbortSignal.timeout(this.timeoutMs),
        // A redirect is answered as a non-2xx refusal, never followed to another endpoint.
        redirect: 'manual',
      })
      text = await res.text()
    } catch (err) {
      if ((err as { name?: unknown })?.name === 'TimeoutError') {
        return `endpoint did not answer within ${this.timeoutMs}ms`
      }
      return `endpoint request failed: ${describeError(err)}`
    }
    if (!res.ok) return `endpoint answered HTTP ${res.status}`
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      return 'endpoint answer is not JSON'
    }
    const { decision, reason } = (body ?? {}) as { decision?: unknown; reason?: unknown }
    if (decision === 'allow') return null
    if (decision !== 'deny') return 'endpoint answer has no valid "decision"'
    return typeof reason === 'string' && reason ? reason : 'denied by endpoint'
  }
}

/** undici wraps the socket error in `cause`; surface it so the reason names the real failure. */
function describeError(err: unknown): string {
  const cause = (err as { cause?: unknown })?.cause
  if (cause instanceof Error) return cause.message
  return err instanceof Error ? err.message : String(err)
}
