// @vitest-environment jsdom

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { setupServer } from 'msw/node'

import type { BarMeta } from '../../api/market'
import { marketHandlers } from './market'

const server = setupServer(...marketHandlers)
const baseUrl = window.location.origin

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

async function barsMeta(query: string): Promise<BarMeta> {
  const response = await fetch(`${baseUrl}/api/bars?${query}`)
  expect(response.status).toBe(200)
  const body = await response.json() as { meta: BarMeta }
  return body.meta
}

// Mirrors the real route: UTA always reports the session it served, and
// Alpaca (no session filter) can only serve the continuous tape.
describe('demo /api/bars session meta', () => {
  it('reports a forced extended session for a UTA stock when none was requested', async () => {
    const meta = await barsMeta('barId=alpaca-paper%7CAAPL&interval=1d')
    expect(meta.session).toBe('extended')
    expect(meta.sessionForced).toBe(true)
  })

  it('forces a regular request on Alpaca to extended', async () => {
    const meta = await barsMeta('barId=alpaca-paper%7CAAPL&interval=1d&session=regular')
    expect(meta.session).toBe('extended')
    expect(meta.sessionForced).toBe(true)
  })

  it('does not flag an extended request that was served as asked', async () => {
    const meta = await barsMeta('barId=alpaca-paper%7CAAPL&interval=1d&session=extended')
    expect(meta.session).toBe('extended')
    expect(meta.sessionForced).toBeUndefined()
  })

  it('stamps no session on vendor bars', async () => {
    const meta = await barsMeta('barId=yfinance%7CAAPL&interval=1d&assetClass=equity&session=regular')
    expect(meta.session).toBeUndefined()
    expect(meta.sessionForced).toBeUndefined()
  })
})
