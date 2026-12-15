import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { IBroker } from '../brokers/types.js'
import type { Operation } from '../git/types.js'
import { createGuardPipeline, resolveGuards } from './index.js'

type Handler = (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void

let server: http.Server
let url: string
let handler: Handler
const received: Array<{ method?: string; contentType?: string; body: unknown }> = []

beforeEach(async () => {
  received.length = 0
  handler = (_req, _body, res) => res.end()
  server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      received.push({ method: req.method, contentType: req.headers['content-type'], body: body ? JSON.parse(body) : undefined })
      handler(req, body, res)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/guard`
})

afterEach(async () => {
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

function respondJson(status: number, payload: unknown): Handler {
  return (_req, _body, res) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(payload))
  }
}

const positions = [{ symbol: 'AAPL' }]
const account = { baseCurrency: 'USD', netLiquidation: '10000', totalCashValue: '5000', unrealizedPnL: '0' }
const broker = {
  getPositions: async () => positions,
  getAccount: async () => account,
} as unknown as IBroker

const placeOrder = {
  action: 'placeOrder',
  contract: { symbol: 'AAPL' },
  order: { action: 'BUY', totalQuantity: 10 },
} as unknown as Operation

function guardedPush(options: Record<string, unknown>) {
  const dispatcher = vi.fn(async () => ({ success: true }))
  const push = createGuardPipeline(dispatcher, broker, resolveGuards([{ type: 'webhook', options }]))
  return { dispatcher, push }
}

describe('webhook guard', () => {
  it('sends the operation to the broker on an explicit allow', async () => {
    handler = respondJson(200, { decision: 'allow' })
    const { dispatcher, push } = guardedPush({ url })

    const result = await push(placeOrder)

    expect(result).toEqual({ success: true })
    expect(dispatcher).toHaveBeenCalledWith(placeOrder)
    expect(received).toEqual([{
      method: 'POST',
      contentType: 'application/json',
      body: { operation: placeOrder, positions, account },
    }])
  })

  it('refuses the push with the endpoint reason on deny', async () => {
    handler = respondJson(200, { decision: 'deny', reason: 'daily loss limit reached' })
    const { dispatcher, push } = guardedPush({ url })

    const result = await push(placeOrder)

    expect(result).toEqual({ success: false, error: '[guard:webhook] daily loss limit reached' })
    expect(dispatcher).not.toHaveBeenCalled()
  })

  it('refuses the push with a generic reason on a deny without one', async () => {
    handler = respondJson(200, { decision: 'deny' })
    const { dispatcher, push } = guardedPush({ url })

    const result = await push(placeOrder)

    expect(result).toEqual({ success: false, error: '[guard:webhook] denied by endpoint' })
    expect(dispatcher).not.toHaveBeenCalled()
  })

  it('refuses the push instead of following a redirect to another endpoint', async () => {
    const other = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ decision: 'allow' }))
    })
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve))
    const otherUrl = `http://127.0.0.1:${(other.address() as AddressInfo).port}/guard`
    handler = (_req, _body, res) => {
      res.writeHead(307, { location: otherUrl })
      res.end()
    }
    const { dispatcher, push } = guardedPush({ url })

    const result = await push(placeOrder) as { success: boolean; error: string }
    other.closeAllConnections()
    await new Promise<void>((resolve) => other.close(() => resolve()))

    expect(result).toEqual({ success: false, error: '[guard:webhook] endpoint answered HTTP 307' })
    expect(dispatcher).not.toHaveBeenCalled()
  })

  it('refuses the push when the endpoint answers non-2xx, even with an allow body', async () => {
    handler = respondJson(500, { decision: 'allow' })
    const { dispatcher, push } = guardedPush({ url })

    const result = await push(placeOrder)

    expect(result).toEqual({ success: false, error: '[guard:webhook] endpoint answered HTTP 500' })
    expect(dispatcher).not.toHaveBeenCalled()
  })

  it('refuses the push when the answer is not JSON', async () => {
    handler = (_req, _body, res) => res.end('ok')
    const { dispatcher, push } = guardedPush({ url })

    const result = await push(placeOrder)

    expect(result).toEqual({ success: false, error: '[guard:webhook] endpoint answer is not JSON' })
    expect(dispatcher).not.toHaveBeenCalled()
  })

  it.each([
    ['missing', {}],
    ['unrecognised', { decision: 'ALLOW' }],
    ['non-object', ['allow']],
  ])('refuses the push when the decision is %s', async (_label, payload) => {
    handler = respondJson(200, payload)
    const { dispatcher, push } = guardedPush({ url })

    const result = await push(placeOrder)

    expect(result).toEqual({ success: false, error: '[guard:webhook] endpoint answer has no valid "decision"' })
    expect(dispatcher).not.toHaveBeenCalled()
  })

  it('refuses the push when the endpoint cannot be reached', async () => {
    const closed = http.createServer()
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve))
    const deadUrl = `http://127.0.0.1:${(closed.address() as AddressInfo).port}/guard`
    await new Promise<void>((resolve) => closed.close(() => resolve()))
    const { dispatcher, push } = guardedPush({ url: deadUrl })

    const result = await push(placeOrder) as { success: boolean; error: string }

    expect(result.success).toBe(false)
    expect(result.error).toMatch(/^\[guard:webhook\] endpoint request failed: .*ECONNREFUSED/)
    expect(dispatcher).not.toHaveBeenCalled()
  })

  it('refuses the push when no answer arrives within timeoutMs', async () => {
    handler = () => { /* never answers */ }
    const { dispatcher, push } = guardedPush({ url, timeoutMs: 50 })

    const result = await push(placeOrder)

    expect(result).toEqual({ success: false, error: '[guard:webhook] endpoint did not answer within 50ms' })
    expect(dispatcher).not.toHaveBeenCalled()
  })

  it('refuses the push when the answer body stalls past timeoutMs', async () => {
    handler = (_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.write('{"decision":')
    }
    const { dispatcher, push } = guardedPush({ url, timeoutMs: 50 })

    const result = await push(placeOrder)

    expect(result).toEqual({ success: false, error: '[guard:webhook] endpoint did not answer within 50ms' })
    expect(dispatcher).not.toHaveBeenCalled()
  })

  it.each([
    ['no url', {}],
    ['a non-string url', { url: 42 }],
    ['an unparsable url', { url: 'not a url' }],
    ['a non-http url', { url: 'file:///etc/passwd' }],
    ['a zero timeout', { url: 'http://127.0.0.1:1/guard', timeoutMs: 0 }],
    ['a non-numeric timeout', { url: 'http://127.0.0.1:1/guard', timeoutMs: 'soon' }],
    ['a fractional timeout', { url: 'http://127.0.0.1:1/guard', timeoutMs: 1.5 }],
    ['a timeout beyond the timer range', { url: 'http://127.0.0.1:1/guard', timeoutMs: 5e9 }],
  ])('throws on creation with %s', (_label, options) => {
    expect(() => resolveGuards([{ type: 'webhook', options }])).toThrow(/^webhook guard/)
  })

  it('leaves the push path unchanged when no webhook guard is configured', async () => {
    const dispatcher = vi.fn(async () => ({ success: true }))
    const push = createGuardPipeline(dispatcher, broker, resolveGuards([]))

    expect(push).toBe(dispatcher)
    expect(await push(placeOrder)).toEqual({ success: true })
    expect(received).toEqual([])
  })
})
