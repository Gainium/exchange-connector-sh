process.env.NODE_ENV = 'testing'

/**
 * Spec `077` §4.4–§4.6: the orders Bitget places to settle a coin-margined
 * contract of a unified account. Rows are shaped after the docs of
 * `/api/v3/trade/history-orders`, with synthetic values. No network.
 *
 * Run: `npm test` (mocha).
 */
import assert from 'node:assert/strict'
import { beforeEach, describe, it } from 'mocha'
import { Futures, StatusEnum } from '../../types'
import BitgetExchange from './index'
import { clearAccountModeCache } from './uta'

const T = 1798000000000

const order = (o: Record<string, unknown> = {}) => ({
  orderId: '1',
  clientOid: 'venue-1',
  category: 'COIN-FUTURES',
  symbol: 'AAAUSD_CM',
  orderType: 'market',
  side: 'sell',
  price: '',
  qty: '100',
  cumExecQty: '100',
  // The same contracts again, as live orders report it (`utaInverseQtyUnit`).
  cumExecValue: '100',
  avgPrice: '2.5',
  orderStatus: 'filled',
  delegateType: 'off_close',
  createdTime: `${T - 1000}`,
  updatedTime: `${T}`,
  ...o,
})

function stub(
  pages: ({ list: unknown[]; cursor?: string } | Error)[],
  o: { futures?: Futures; mode?: string } = {},
) {
  const ex = new BitgetExchange(
    o.futures ?? Futures.coinm,
    'k',
    's',
    'p',
  ) as any
  ex.checkLimits = async () => undefined
  const calls: any[] = []
  ex.orderClient = {
    getAccountSettingsV3: async () => ({
      data: { accountMode: o.mode ?? 'unified', holdMode: 'hedge_mode' },
    }),
    getHistoryOrdersV3: async (params: any) => {
      calls.push(params)
      const page = pages[calls.length - 1]
      if (page instanceof Error || !page) {
        throw { code: 400, body: { code: '40014', msg: 'refused' } }
      }
      return { code: '00000', data: page }
    },
  }
  ex.client = {
    getFuturesFills: async () => ({ code: '00000', data: { fillList: [] } }),
  }
  return { ex, calls }
}

describe('spec 077 bitget unified coin-margined settlements', () => {
  beforeEach(() => clearAccountModeCache())

  it('§4.4 §4.5 a delisting close is a settlement fill in the base coin', async () => {
    const { ex, calls } = stub([{ list: [order()] }])
    const res = await ex.getAccountFills()
    assert.equal(res.status, StatusEnum.ok)
    assert.equal(res.settlements, true)
    assert.deepEqual(res.data, [
      {
        fillId: '1',
        orderId: '1',
        clientOrderId: '',
        symbol: 'AAAUSD',
        side: 'SELL',
        price: '2.5',
        quantity: '40',
        timestamp: T,
        fillType: 'settlement',
      },
    ])
    assert.equal(calls[0].category, 'COIN-FUTURES')
    assert.equal(calls[0].symbol, undefined)
  })

  it('§4.4 only settlements that executed at a price, newest first', async () => {
    const { ex } = stub([
      {
        list: [
          order({ orderId: 'a', updatedTime: `${T - 5000}` }),
          order({ orderId: 'b', delegateType: 'delivery_close_long' }),
          order({
            orderId: 'c',
            delegateType: 'delivery_close_short',
            side: 'buy',
            updatedTime: `${T + 1}`,
          }),
          order({ orderId: 'd', delegateType: 'normal' }),
          order({ orderId: 'e', delegateType: undefined }),
          order({ orderId: 'f', cumExecQty: '0' }),
          order({ orderId: 'g', avgPrice: '0', price: '9' }),
        ],
      },
    ])
    const res = await ex.getAccountFills()
    assert.deepEqual(
      res.data.map((f: any) => [f.orderId, f.side]),
      [
        ['c', 'BUY'],
        ['b', 'SELL'],
        ['a', 'SELL'],
      ],
    )
  })

  it('§4.4 follows the cursor, asks for the time before `sinceMs`', async () => {
    const full = Array.from({ length: 100 }, (_, i) =>
      order({ orderId: `n${i}`, delegateType: 'normal' }),
    )
    const { ex, calls } = stub([
      { list: full, cursor: 'next' },
      { list: [order()] },
    ])
    const res = await ex.getAccountFills(T)
    assert.equal(res.data.length, 1)
    assert.deepEqual(
      calls.map((c) => [c.cursor, c.endTime]),
      [
        [undefined, `${T - 1}`],
        ['next', `${T - 1}`],
      ],
    )
  })

  it('§4.4 a page that fails is a failed read, not a shorter one', async () => {
    const full = Array.from({ length: 100 }, () => order())
    const { ex } = stub([{ list: full, cursor: 'next' }, new Error()])
    const res = await ex.getAccountFills()
    assert.equal(res.status, StatusEnum.notok)
    assert.equal(res.settlements, undefined)
  })

  it('§4.6 other accounts and markets answer as before', async () => {
    const usdm = stub([], { futures: Futures.usdm })
    const a = await usdm.ex.getAccountFills()
    assert.deepEqual([a.status, a.data, a.settlements], ['OK', [], undefined])
    clearAccountModeCache()
    const classic = stub([], { mode: 'classic' })
    const b = await classic.ex.getAccountFills()
    assert.deepEqual([b.status, b.data, b.settlements], ['OK', [], undefined])
    assert.equal(usdm.calls.length + classic.calls.length, 0)
  })
})
