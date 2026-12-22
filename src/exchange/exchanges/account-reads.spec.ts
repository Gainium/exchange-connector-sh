process.env.NODE_ENV = 'testing'

/**
 * What an account read says must be true: a direction the venue states, "part
 * of it is missing" when it is, and a cancel that names the right order.
 * No network: the clients are stubbed. Run: `npm test`.
 */
import { describe, it } from 'mocha'
import { strict as assert } from 'assert'
import { Futures, StatusEnum } from '../types'
import BitgetExchange from './bitget'
import HyperliquidExchange, { HyperliquidAssets } from './hyperliquid'
import KucoinExchange from './kucoin'
import OKXExchange from './okx'

describe('account reads', () => {
  it('bitget: the direction is holdSide in both position modes', () => {
    const ex = new BitgetExchange(Futures.usdm, 'k', 's', 'p') as any
    const side = (posMode: string, holdSide: string) =>
      ex.convertPosition({ posMode, holdSide, total: '2' }).positionSide
    assert.equal(side('one_way_mode', 'short'), 'SHORT')
    assert.equal(side('one_way_mode', 'long'), 'LONG')
    assert.equal(side('hedge_mode', 'short'), 'SHORT')
    assert.equal(side('hedge_mode', 'long'), 'LONG')
  })

  it('okx: no instrument list is an error, not "nothing open"', async () => {
    const ex = new OKXExchange(Futures.usdm, 'k', 's', 'p') as any
    ex.checkLimits = async () => undefined
    ex.getAllExchangeInfo = async () => ({
      status: StatusEnum.notok,
      data: null,
      reason: 'busy',
    })
    ex.client.getPositions = async () => [{ instId: 'BTC-USDT-SWAP' }]
    ex.client.getOrderList = async () => [{ instId: 'BTC-USDT-SWAP' }]
    assert.equal((await ex.futures_getPositions()).status, StatusEnum.notok)
    assert.equal(
      (await ex.getAllOpenOrders(undefined, true)).status,
      StatusEnum.notok,
    )
  })

  it('okx: a swap order is canceled under its instrument id', async () => {
    const ex = new OKXExchange(Futures.usdm, 'k', 's', 'p') as any
    ex.checkLimits = async () => undefined
    ex.ensureXperpMap = async () => undefined
    ex.convertOrder = async (o: any) => o
    const asked: any[] = []
    ex.client.cancelOrder = async (r: any) => {
      asked.push(r)
      return [{ sCode: '0', ordId: r.ordId, clOrdId: '' }]
    }
    ex.client.getOrderDetails = async (r: any) => {
      asked.push(r)
      return [{ ordId: r.ordId, state: 'canceled' }]
    }
    const res = await ex.cancelOrderByOrderIdAndSymbol({
      symbol: 'BTC-USDT',
      orderId: '7',
    })
    assert.equal(res.status, StatusEnum.ok)
    assert.deepEqual(asked, [
      { ordId: '7', instId: 'BTC-USDT-SWAP' },
      { ordId: '7', instId: 'BTC-USDT-SWAP' },
    ])
  })

  it('kucoin futures: an order id is not a client id', async () => {
    const ex = new KucoinExchange(Futures.usdm, 'k', 's', 'p') as any
    ex.checkLimits = async () => undefined
    ex.convertOrder = async (o: any) => o
    const byOrder: any[] = []
    ex.client.cancelFuturesOrderByClientId = async () => {
      throw new Error('wrong endpoint')
    }
    ex.client.cancelFuturesOrderByOrderId = async (r: any) => {
      byOrder.push(r)
      return { status: StatusEnum.ok, data: {} }
    }
    ex.client.getFuturesOrderById = async () => ({
      status: StatusEnum.ok,
      data: { id: '7' },
    })
    const res = await ex.futures_cancelOrderByOrderIdAndSymbol({
      symbol: 'XBTUSDTM',
      orderId: '7',
    })
    assert.equal(res.status, StatusEnum.ok)
    assert.deepEqual(byOrder, [{ id: '7' }])
  })

  it('hyperliquid: a dex that does not answer marks the list incomplete', async () => {
    const assets = HyperliquidAssets.getInstance() as any
    const dexes = assets.listDexNames
    assets.listDexNames = async () => []
    try {
      const ex = new HyperliquidExchange(
        Futures.usdm,
        '0x1111111111111111111111111111111111111111',
        `0x${'11'.repeat(32)}`,
      ) as any
      const good = async (_d: unknown, timeProfile: unknown) => ({
        timeProfile,
        state: { assetPositions: [] },
        orders: [],
      })
      const bad = async () => {
        throw new Error('429 Too Many Requests')
      }
      for (const [read, incomplete] of [
        [good, undefined],
        [bad, true],
      ] as const) {
        ex.fetchClearinghouseState = read
        ex.fetchOpenOrdersForDex = read
        const p = await ex.futures_getPositions()
        const o = await ex.getAllOpenOrders(undefined, true)
        assert.equal(p.status, StatusEnum.ok)
        assert.equal(p.incomplete, incomplete)
        assert.equal(o.incomplete, incomplete)
      }
    } finally {
      assets.listDexNames = dexes
    }
  })
})
