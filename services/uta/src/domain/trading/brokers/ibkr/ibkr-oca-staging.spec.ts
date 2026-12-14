/**
 * Staging → commit → push → TWS wire encoding for an OCA exit leg. The homelab
 * gateway always stages ocaType 2, so it must survive every layer unchanged.
 */

import { describe, it, expect, vi } from 'vitest'
import { Contract, EClient, MAX_CLIENT_VER, Order, type EWrapper } from '@traderalice/ibkr'
import { UnifiedTradingAccount } from '../../UnifiedTradingAccount.js'
import { IbkrBroker } from './IbkrBroker.js'
import contractCorpus from './__fixtures__/contract-resolution.v1.json'

class CaptureClient extends EClient {
  readonly sent: string[] = []
  override isConnected(): boolean { return true }
  override serverVersion(): number { return MAX_CLIENT_VER }
  override sendMsg(_msgId: number, msg: string): void { this.sent.push(msg) }
}

function aaplContract(): Contract {
  const recorded = contractCorpus.cases.find(item => item.name === 'aapl-stock')!.canonical
  const contract = Object.assign(new Contract(), recorded)
  contract.secType = recorded.secType as Contract['secType']
  return contract
}

/** IbkrBroker over a stub bridge whose client encodes through the real EClient. */
function wiredBroker() {
  const broker = new IbkrBroker({ id: 'ibkr-test', host: '127.0.0.1', port: 7497, clientId: 91 })
  const wire = new CaptureClient({ error: () => {} } as unknown as EWrapper)
  const placed: Array<{ orderId: number; contract: Contract; order: Order }> = []
  let nextOrderId = 42
  const bridge = {
    connectionDead: false,
    allocReqId: vi.fn(() => 17),
    requestCollector: vi.fn(async () => [{ contract: aaplContract() }]),
    requestCurrentTime: vi.fn(async () => 1_784_289_600),
    getNextOrderId: vi.fn(() => nextOrderId++),
    requestOrder: vi.fn(async () => ({ orderState: { status: 'Submitted' } })),
    markDead: vi.fn(),
    setConnectionStateListener: vi.fn(),
    stopAccountSubscription: vi.fn(),
    lastInboundAt: 0,
  }
  const client = {
    isConnected: () => true,
    reqContractDetails: vi.fn(),
    placeOrder: (orderId: number, contract: Contract, order: Order) => {
      placed.push({ orderId, contract, order })
      wire.placeOrder(orderId, contract, order)
    },
    cancelOrder: vi.fn(),
    disconnect: vi.fn(),
  }
  ;(broker as unknown as { bridge: unknown }).bridge = bridge
  ;(broker as unknown as { client: unknown }).client = client
  // Push snapshots account state afterwards; only the order path is under test.
  vi.spyOn(broker, 'getAccount').mockResolvedValue({ netLiquidation: '0', totalCashValue: '0', unrealizedPnL: '0' } as never)
  vi.spyOn(broker, 'getPositions').mockResolvedValue([])
  vi.spyOn(broker, 'getOrders').mockResolvedValue([])
  return { broker, wire, placed }
}

/** Field index of ocaType, found by re-encoding with only ocaType changed. */
function ocaTypeFieldIndex(placed: { orderId: number; contract: Contract; order: Order }): number {
  const encode = (ocaType: number) => {
    const probe = new CaptureClient({ error: () => {} } as unknown as EWrapper)
    probe.placeOrder(placed.orderId, placed.contract, Object.assign(new Order(), placed.order, { ocaType }))
    return probe.sent[0]!.split('\0')
  }
  const a = encode(1)
  const b = encode(3)
  const diffs = a.flatMap((field, i) => (field !== b[i] ? [i] : []))
  expect(diffs).toHaveLength(1)
  return diffs[0]!
}

async function stageAndPush(extra: Record<string, unknown>) {
  const { broker, wire, placed } = wiredBroker()
  const uta = new UnifiedTradingAccount(broker)
  uta.stagePlaceOrder({
    aliceId: `ibkr-test|${aaplContract().conId}`,
    action: 'SELL', orderType: 'STP', totalQuantity: '1', auxPrice: '90',
    ...extra,
  })
  uta.commit('exit leg')
  try {
    const pushed = await uta.push(uta.status().pendingHash!)
    expect(pushed.rejected).toEqual([])
  } finally {
    await uta.close()
  }
  expect(placed).toHaveLength(1)
  expect(wire.sent).toHaveLength(1)
  const fields = wire.sent[0]!.split('\0')
  return { order: placed[0]!.order, ocaTypeOnWire: fields[ocaTypeFieldIndex(placed[0]!)] }
}

describe('IBKR OCA staging reaches the TWS encoder', () => {
  it('carries a staged ocaGroup with ocaType 2 onto the wire', async () => {
    const { order, ocaTypeOnWire } = await stageAndPush({ ocaGroup: 'aapl-exit', ocaType: 2 })
    expect(order.ocaGroup).toBe('aapl-exit')
    expect(order.ocaType).toBe(2)
    expect(ocaTypeOnWire).toBe('2')
  })

  it('leaves an order without ocaGroup or ocaType unlinked (ocaType 0)', async () => {
    const { order, ocaTypeOnWire } = await stageAndPush({})
    expect(order.ocaGroup).toBe('')
    expect(order.ocaType).toBe(0)
    expect(ocaTypeOnWire).toBe('0')
  })
})
