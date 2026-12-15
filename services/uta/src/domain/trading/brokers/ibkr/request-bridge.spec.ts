import { describe, it, expect, vi } from 'vitest'
import Decimal from 'decimal.js'
import { Contract, Order, OrderState } from '@traderalice/ibkr'
import { RequestBridge, CANCEL_ORDER_ANSWER } from './request-bridge.js'

function status(bridge: RequestBridge, orderId: number, value: string, filled = 0): void {
  bridge.orderStatus(orderId, value, new Decimal(filled), new Decimal(5 - filled), filled ? 101 : 0, 0, 0, 0, 0, '', 0)
}

function openOrder(bridge: RequestBridge, orderId: number, value: string): void {
  const state = new OrderState()
  state.status = value
  bridge.openOrder(orderId, new Contract(), new Order(), state)
}

describe('RequestBridge — cancel request gating', () => {
  it('does not complete a cancel on a live status', async () => {
    const bridge = new RequestBridge()
    const pending = bridge.requestOrder(31, 1_000, CANCEL_ORDER_ANSWER)

    openOrder(bridge, 31, 'Submitted')
    status(bridge, 31, 'Submitted')
    let settled = false
    void pending.then(() => { settled = true }, () => { settled = true })
    await Promise.resolve()
    expect(settled).toBe(false)

    status(bridge, 31, 'Cancelled')
    await expect(pending).resolves.toMatchObject({ orderState: { status: 'Cancelled' } })
  })

  it('answers a cancel with Filled when the fill beat it', async () => {
    const bridge = new RequestBridge()
    const pending = bridge.requestOrder(34, 1_000, CANCEL_ORDER_ANSWER)
    openOrder(bridge, 34, 'Filled')
    await expect(pending).resolves.toMatchObject({ orderState: { status: 'Filled' } })
  })

  it('parks PendingCancel so a fill that lands during the cancel wins', async () => {
    vi.useFakeTimers()
    try {
      const bridge = new RequestBridge()
      const pending = bridge.requestOrder(35, 30_000, CANCEL_ORDER_ANSWER)
      status(bridge, 35, 'PendingCancel')
      await vi.advanceTimersByTimeAsync(500)
      status(bridge, 35, 'Filled', 5)
      await expect(pending).resolves.toMatchObject({ orderState: { status: 'Filled' } })
    } finally {
      vi.useRealTimers()
    }
  })

  it('answers with the parked PendingCancel when nothing confirms it in time', async () => {
    vi.useFakeTimers()
    try {
      const bridge = new RequestBridge()
      const pending = bridge.requestOrder(36, 30_000, CANCEL_ORDER_ANSWER)
      status(bridge, 36, 'PendingCancel')
      await vi.advanceTimersByTimeAsync(5_000)
      await expect(pending).resolves.toMatchObject({ orderState: { status: 'PendingCancel' } })
    } finally {
      vi.useRealTimers()
    }
  })

  it('still answers an ungated placement request on its first openOrder', async () => {
    const bridge = new RequestBridge()
    const pending = bridge.requestOrder(37, 1_000)
    openOrder(bridge, 37, 'PreSubmitted')
    await expect(pending).resolves.toMatchObject({ orderState: { status: 'PreSubmitted' } })
  })
})
