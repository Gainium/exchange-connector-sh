process.env.NODE_ENV = 'testing'

/**
 * Spec `specs/057.binance-futures-account-fills.md`.
 *
 * Binance USDⓈ-M and COIN-M answered the account-fills read with an empty page
 * (the abstract default), so main-app could never price a futures deal closed
 * outside the bot (a hand close in the app, a liquidation) and booked it with
 * no exit price. These pin the per-symbol `userTrades` read, its attribution
 * through each order's client id, and the mapping onto `AccountFill`.
 *
 * Run: `npm test` (mocha). No network — the REST clients are stubbed.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'mocha'
import { ExchangeDomain, Futures, StatusEnum } from '../../types'
import BinanceExchange from './index'
import {
  binanceOrderOrigin,
  binanceTradeToAccountFill,
  binanceTradesToAccountFills,
  binanceSpotTradeAsTrade,
  type BinanceFuturesTrade,
  type BinanceSpotTrade,
} from './accountFills'

const DAY = 24 * 60 * 60 * 1000

const trade = (over: Partial<BinanceFuturesTrade>): BinanceFuturesTrade => ({
  id: 1,
  orderId: 100,
  symbol: 'IOTXUSDT',
  side: 'SELL',
  price: '0.01520',
  qty: '509496',
  time: 1795709000000,
  commission: '3.87',
  commissionAsset: 'USDT',
  realizedPnl: '-120.5',
  ...over,
})

type Stub = {
  trades?: (ask: Record<string, unknown>) => unknown[]
  spotTrades?: (ask: Record<string, unknown>) => unknown[]
  orders?: Record<string, string>
  orderError?: (orderId: string) => unknown
}

function stub(futures: Futures | null, s: Stub = {}) {
  const ex = new BinanceExchange(
    ExchangeDomain.com,
    futures as Futures,
    'k',
    's',
  ) as any
  const tradeAsks: Record<string, unknown>[] = []
  const orderAsks: Record<string, unknown>[] = []
  const limits: { request: string; weight: number }[] = []
  ex.checkLimits = async (
    request: string,
    _t: string,
    weight: number,
    tp: unknown,
  ) => {
    limits.push({ request, weight })
    return tp
  }
  const client = {
    getAccountTrades: async (params: Record<string, unknown>) => {
      tradeAsks.push(params)
      return s.trades ? s.trades(params) : []
    },
    getOrder: async (params: Record<string, unknown>) => {
      orderAsks.push(params)
      const id = `${params.orderId}`
      const err = s.orderError?.(id)
      if (err) {
        throw err
      }
      const cid = s.orders?.[id]
      if (cid === undefined) {
        throw Object.assign(new Error('Order does not exist.'), {
          code: -2013,
        })
      }
      return { orderId: +id, clientOrderId: cid }
    },
  }
  ex.usdmClient = client
  ex.coinmClient = client
  ex.client = {
    getAccountTradeList: async (params: Record<string, unknown>) => {
      tradeAsks.push(params)
      if (!s.spotTrades) {
        throw new Error('spot must not be read')
      }
      return s.spotTrades(params)
    },
    getOrder: client.getOrder,
  }
  return { ex, tradeAsks, orderAsks, limits }
}

describe('spec 057 — binance futures account fills', () => {
  it('§1.1 (058 §1.1) spot with no symbol answers an empty page and reads nothing', async () => {
    const { ex, orderAsks } = stub(null)
    const res = await ex.getAccountFills()
    assert.equal(res.status, StatusEnum.ok)
    assert.deepEqual(res.data, [])
    assert.equal(orderAsks.length, 0)
  })

  it('§1.1 futures with no symbol answers an empty page and reads nothing', async () => {
    const { ex, tradeAsks } = stub(Futures.usdm)
    const res = await ex.getAccountFills()
    assert.equal(res.status, StatusEnum.ok)
    assert.deepEqual(res.data, [])
    assert.equal(tradeAsks.length, 0)
  })

  it('§1.2 USDⓈ-M reads that symbol’s userTrades, weight 5', async () => {
    const { ex, tradeAsks, limits } = stub(Futures.usdm, {
      trades: () => [trade({})],
      orders: { '100': 'web_abc123' },
    })
    const res = await ex.getAccountFills(undefined, 'IOTXUSDT')
    assert.equal(res.status, StatusEnum.ok)
    assert.equal(res.data.length, 1)
    assert.equal(tradeAsks.length, 1)
    assert.equal(tradeAsks[0].symbol, 'IOTXUSDT')
    assert.equal(tradeAsks[0].limit, 1000)
    assert.equal('endTime' in tradeAsks[0], false)
    assert.equal('startTime' in tradeAsks[0], false)
    assert.deepEqual(
      limits.find((l) => l.request === 'getAccountFills'),
      { request: 'getAccountFills', weight: 5 },
    )
  })

  it('§1.2 COIN-M reads the same feed at weight 20', async () => {
    const { ex, tradeAsks, limits } = stub(Futures.coinm, {
      trades: () => [trade({ symbol: 'BTCUSD_PERP', qty: '12' })],
      orders: { '100': 'ios_x' },
    })
    const res = await ex.getAccountFills(undefined, 'BTCUSD_PERP')
    assert.equal(res.status, StatusEnum.ok)
    assert.equal(tradeAsks[0].symbol, 'BTCUSD_PERP')
    assert.deepEqual(
      limits.find((l) => l.request === 'getAccountFills'),
      { request: 'getAccountFills', weight: 20 },
    )
    assert.equal(res.data[0].quantity, '12')
    assert.equal('fee' in res.data[0], false)
  })

  it('§1.3 `sinceMs` reads the 7 days strictly before it', async () => {
    const { ex, tradeAsks } = stub(Futures.usdm, { trades: () => [] })
    await ex.getAccountFills(1795709000000, 'IOTXUSDT')
    assert.equal(tradeAsks[0].endTime, 1795709000000 - 1)
    assert.equal(tradeAsks[0].startTime, 1795709000000 - 7 * DAY)
  })

  it('§1.4 a full page is followed forward to the newest trades', async () => {
    const full = Array.from({ length: 1000 }, (_, i) =>
      trade({ id: i + 1, orderId: 100, time: 1795700000000 + i }),
    )
    const { ex, tradeAsks } = stub(Futures.usdm, {
      trades: (ask) =>
        ask.startTime
          ? [trade({ id: 5000, orderId: 200, time: 1795709000000 })]
          : full,
      orders: { '100': 'x-bot-1', '200': 'web_hand' },
    })
    const res = await ex.getAccountFills(undefined, 'IOTXUSDT')
    assert.equal(tradeAsks.length, 2)
    assert.equal(tradeAsks[1].startTime, 1795700000000 + 999 + 1)
    assert.equal(res.data[0].fillId, '5000')
    assert.equal(res.data.length, 1001)
  })

  it('§1.5 attribution: a hand close is not ours, a bot order is', async () => {
    const { ex, orderAsks } = stub(Futures.usdm, {
      trades: () => [
        trade({ id: 1, orderId: 100, time: 10, side: 'BUY' }),
        trade({ id: 2, orderId: 200, time: 20 }),
        trade({ id: 3, orderId: 200, time: 21 }),
      ],
      orders: { '100': 'x-AbCdEf-1795', '200': 'web_q1w2e3' },
    })
    const res = await ex.getAccountFills(undefined, 'IOTXUSDT')
    assert.deepEqual(
      res.data.map((f: any) => [f.fillId, f.clientOrderId, f.source]),
      [
        ['3', '', 'WEB'],
        ['2', '', 'WEB'],
        ['1', 'x-AbCdEf-1795', 'API'],
      ],
    )
    // one order lookup per distinct order, not per trade
    assert.equal(orderAsks.length, 2)
    assert.equal(orderAsks[0].symbol, 'IOTXUSDT')
  })

  it('§1.5 venue-assigned ids are classified', () => {
    assert.deepEqual(binanceOrderOrigin('web_abc'), {
      source: 'WEB',
      venueAssigned: true,
    })
    assert.deepEqual(binanceOrderOrigin('android_abc').source, 'ANDROID')
    assert.deepEqual(binanceOrderOrigin('electron_abc').source, 'ELECTRON')
    assert.deepEqual(binanceOrderOrigin('autoclose-1795709000000'), {
      source: 'SYS',
      fillType: 'liquidation',
      venueAssigned: true,
    })
    assert.equal(
      binanceOrderOrigin('adl_autoclose').fillType,
      'unwindCounterparty',
    )
    assert.equal(
      binanceOrderOrigin('settlement_autoclose-1795').venueAssigned,
      true,
    )
    assert.deepEqual(binanceOrderOrigin('x-AbCd-123'), {
      source: 'API',
      venueAssigned: false,
    })
    assert.deepEqual(binanceOrderOrigin('webhook-tool-1'), {
      source: 'API',
      venueAssigned: false,
    })
  })

  it('§1.6 maps one trade onto AccountFill', () => {
    assert.deepEqual(
      binanceTradeToAccountFill(trade({ symbol: 'iotxusdt' }), 'web_a', true),
      {
        fillId: '1',
        orderId: '100',
        clientOrderId: '',
        symbol: 'IOTXUSDT',
        side: 'SELL',
        price: '0.01520',
        quantity: '509496',
        timestamp: 1795709000000,
        source: 'WEB',
        fee: '3.87',
        realizedPnl: '-120.5',
      },
    )
  })

  it('§1.6 a fee paid in another coin (BNB) is not reported', () => {
    const f = binanceTradeToAccountFill(
      trade({ commissionAsset: 'BNB', commission: '0.001' }),
      'web_a',
      true,
    )
    assert.equal('fee' in f, false)
  })

  it('§1.7 the run stops at the newest trade it cannot attribute', () => {
    const fills = binanceTradesToAccountFills(
      [
        trade({ id: 1, orderId: 100, time: 10 }),
        trade({ id: 2, orderId: 999, time: 20 }),
        trade({ id: 3, orderId: 200, time: 30 }),
      ],
      new Map([
        ['100', 'web_a'],
        ['200', 'web_b'],
      ]),
      true,
    )
    assert.deepEqual(
      fills.map((f) => f.fillId),
      ['3'],
    )
  })

  it('§1.7 an order the venue no longer has ends the run, not the read', async () => {
    const { ex } = stub(Futures.usdm, {
      trades: () => [
        trade({ id: 1, orderId: 100, time: 10 }),
        trade({ id: 2, orderId: 999, time: 20 }),
        trade({ id: 3, orderId: 200, time: 30 }),
      ],
      orders: { '100': 'web_a', '200': 'web_b' },
    })
    const res = await ex.getAccountFills(undefined, 'IOTXUSDT')
    assert.equal(res.status, StatusEnum.ok)
    assert.deepEqual(
      res.data.map((f: any) => f.fillId),
      ['3'],
    )
  })

  it('§1.8 a venue error answers NOTOK instead of throwing', async () => {
    const { ex } = stub(Futures.usdm, {
      trades: () => {
        throw Object.assign(new Error('Invalid API-key'), { code: -2015 })
      },
    })
    const res = await ex.getAccountFills(undefined, 'IOTXUSDT')
    assert.equal(res.status, StatusEnum.notok)
  })

  it('§1.8 an order lookup error other than not-found answers NOTOK', async () => {
    const { ex } = stub(Futures.usdm, {
      trades: () => [trade({})],
      orderError: () =>
        Object.assign(new Error('Invalid API-key'), { code: -2015 }),
    })
    const res = await ex.getAccountFills(undefined, 'IOTXUSDT')
    assert.equal(res.status, StatusEnum.notok)
  })
})

/**
 * Spec `specs/058.binance-spot-account-fills.md`. Spot answered an empty page,
 * so a spot deal whose take-profit fill the bot missed had no venue record any
 * caller could read. These pin the per-symbol `myTrades` read in 24 h slices.
 */
const spotTrade = (over: Partial<BinanceSpotTrade>): BinanceSpotTrade => ({
  id: 7,
  orderId: 700,
  symbol: 'JSTUSDT',
  isBuyer: false,
  price: '0.06318',
  qty: '452.2',
  time: 1776358800000,
  commission: '0.0285',
  commissionAsset: 'USDT',
  ...over,
})

describe('spec 058 — binance spot account fills', () => {
  it('§1.2 spot reads that symbol’s myTrades, weight 20, venue default with no sinceMs', async () => {
    const { ex, tradeAsks, limits } = stub(null, {
      spotTrades: () => [spotTrade({})],
      orders: { '700': 'x-BKSVA3NTD-RO-abc' },
    })
    const res = await ex.getAccountFills(undefined, 'JSTUSDT')
    assert.equal(res.status, StatusEnum.ok)
    assert.equal(res.data.length, 1)
    assert.equal(tradeAsks.length, 1)
    assert.equal(tradeAsks[0].symbol, 'JSTUSDT')
    assert.equal(tradeAsks[0].limit, 1000)
    assert.equal('startTime' in tradeAsks[0], false)
    assert.equal('endTime' in tradeAsks[0], false)
    assert.deepEqual(
      limits.find((l) => l.request === 'getAccountFills'),
      { request: 'getAccountFills', weight: 20 },
    )
  })

  it('§1.3 `sinceMs` reads seven 24 h slices strictly before it, newest first', async () => {
    const since = 1776470400000 // 2026-04-18T00:00Z
    const { ex, tradeAsks } = stub(null, {
      spotTrades: () => [],
    })
    const res = await ex.getAccountFills(since, 'JSTUSDT')
    assert.equal(res.status, StatusEnum.ok)
    assert.deepEqual(res.data, [])
    assert.equal(tradeAsks.length, 7)
    tradeAsks.forEach((a, i) => {
      assert.equal(a.endTime, since - 1 - i * DAY)
      assert.equal(a.startTime, since - (i + 1) * DAY)
      assert.ok(+(a.endTime as number) - +(a.startTime as number) < DAY)
    })
  })

  it('§1.3 a trade two days back is found from one call', async () => {
    const since = 1776470400000
    const t = spotTrade({ time: since - 1.5 * DAY })
    const { ex } = stub(null, {
      spotTrades: (a) =>
        +t.time >= +(a.startTime as number) && +t.time <= +(a.endTime as number)
          ? [t]
          : [],
      orders: { '700': 'x-BKSVA3NTD-RO-abc' },
    })
    const res = await ex.getAccountFills(since, 'JSTUSDT')
    assert.equal(res.status, StatusEnum.ok)
    assert.equal(res.data.length, 1)
    assert.equal(res.data[0].timestamp, +t.time)
  })

  it('§1.4 a spot trade maps with side from isBuyer and a quote fee', () => {
    const sell = binanceSpotTradeAsTrade(spotTrade({}))
    assert.equal(sell.side, 'SELL')
    const buy = binanceSpotTradeAsTrade(
      spotTrade({ isBuyer: true, commissionAsset: 'JST', commission: '0.4' }),
    )
    assert.equal(buy.side, 'BUY')
    const [f] = binanceTradesToAccountFills(
      [sell],
      new Map([['700', 'x-BKSVA3NTD-RO-abc']]),
      true,
    )
    assert.deepEqual(f, {
      fillId: '7',
      orderId: '700',
      clientOrderId: 'x-BKSVA3NTD-RO-abc',
      symbol: 'JSTUSDT',
      side: 'SELL',
      price: '0.06318',
      quantity: '452.2',
      timestamp: 1776358800000,
      source: 'API',
      fee: '0.0285',
    })
    const [b] = binanceTradesToAccountFills(
      [buy],
      new Map([['700', 'web_1']]),
      true,
    )
    assert.equal(b.fee, undefined, 'a base-coin fee is not a quote fee')
    assert.equal(b.clientOrderId, '')
    assert.equal(b.source, 'WEB')
  })

  it('§1.5 spot attributes each order once through the spot getOrder', async () => {
    const { ex, orderAsks, limits } = stub(null, {
      spotTrades: () => [
        spotTrade({ id: 1, orderId: 700 }),
        spotTrade({ id: 2, orderId: 700, time: 1776358800001 }),
        spotTrade({ id: 3, orderId: 701, time: 1776358700000 }),
      ],
      orders: { '700': 'x-BKSVA3NTD-RO-abc', '701': 'web_z' },
    })
    const res = await ex.getAccountFills(undefined, 'JSTUSDT')
    assert.equal(res.status, StatusEnum.ok)
    assert.equal(res.data.length, 3)
    assert.equal(orderAsks.length, 2)
    assert.equal(res.data[2].source, 'WEB')
    assert.ok(limits.some((l) => l.request === 'getOrder' && l.weight >= 2))
  })

  it('§1.6 a spot venue error answers NOTOK instead of throwing', async () => {
    const { ex } = stub(null, {
      spotTrades: () => {
        throw Object.assign(new Error('Invalid API-key'), { code: -2015 })
      },
    })
    const res = await ex.getAccountFills(undefined, 'JSTUSDT')
    assert.equal(res.status, StatusEnum.notok)
  })
})

/**
 * Spec `specs/084.binance-account-fills-say-when-cut.md`. A list that stops at
 * an order it cannot look up reads exactly like a week with fewer trades.
 */
describe('spec 084 — binance account fills say when they are cut', () => {
  const read = async (s: Stub, sinceMs?: number) =>
    stub(Futures.usdm, s).ex.getAccountFills(sinceMs, 'IOTXUSDT')

  it('§2.1 a complete list, or an empty one, is not cut', async () => {
    const full = await read({
      trades: () => [trade({})],
      orders: { '100': 'web_a' },
    })
    assert.equal(full.cut, false)
    assert.equal(full.data.length, 1)
    assert.equal((await read({})).cut, false)
  })

  it('§2.2 an order the venue no longer has cuts the list', async () => {
    const res = await read({
      trades: () => [
        trade({ id: 1, orderId: 999, time: 10 }),
        trade({ id: 2, orderId: 200, time: 20 }),
      ],
      orders: { '200': 'web_b' },
    })
    assert.equal(res.status, StatusEnum.ok)
    assert.equal(res.data.length, 1)
    assert.equal(res.cut, true)
  })

  it('§2.2 no order of the window can be looked up: empty and cut', async () => {
    const res = await read({ trades: () => [trade({ orderId: 999 })] })
    assert.deepEqual(res.data, [])
    assert.equal(res.cut, true)
  })

  it('§2.3 more than 20 orders cuts the list, exactly 20 does not', async () => {
    const of = (n: number): Stub => ({
      trades: () =>
        Array.from({ length: n }, (_, i) =>
          trade({ id: i + 1, orderId: 100 + i, time: 1000 + i }),
        ),
      orders: Object.fromEntries(
        Array.from({ length: n }, (_, i) => [`${100 + i}`, 'web_a']),
      ),
    })
    assert.equal((await read(of(20))).cut, false)
    const over = await read(of(21))
    assert.equal(over.data.length, 20)
    assert.equal(over.cut, true)
  })

  it('§2.4 more trades than the pages hold cuts the list', async () => {
    const since = 1795709000000
    const page = (ask: Record<string, unknown>) =>
      Array.from({ length: 1000 }, (_, i) =>
        trade({
          id: +(ask.startTime as number) + i,
          time: +(ask.startTime as number) + i,
        }),
      )
    const res = await read({ trades: page, orders: { '100': 'web_a' } }, since)
    assert.equal(res.data.length, 5000)
    assert.equal(res.cut, true)
  })

  it('§2.4 a full page that reaches the end of the window is not cut', async () => {
    const since = 1795709000000
    const res = await read(
      {
        trades: () =>
          Array.from({ length: 1000 }, (_, i) =>
            trade({ id: i + 1, time: since - 1000 + i }),
          ),
        orders: { '100': 'web_a' },
      },
      since,
    )
    assert.equal(res.data.length, 1000)
    assert.equal(res.cut, false)
  })

  it('§2.5 spot answers the same way', async () => {
    const { ex } = stub(null, { spotTrades: () => [spotTrade({})] })
    const res = await ex.getAccountFills(undefined, 'JSTUSDT')
    assert.deepEqual(res.data, [])
    assert.equal(res.cut, true)
  })

  it('§2.6 a failed read stays NOTOK', async () => {
    const res = await read({
      trades: () => {
        throw Object.assign(new Error('Invalid API-key'), { code: -2015 })
      },
    })
    assert.equal(res.status, StatusEnum.notok)
  })
})
