process.env.NODE_ENV = 'testing'

/**
 * AsterExchange against REAL Aster answers (spec 431 L0). Every response the
 * fake transport serves is a body captured from the live testnet/mainnet API
 * in P0 (`./fixtures/`, wallet addresses replaced by placeholders). No
 * synthetic venue bodies, except where a test needs a transport failure.
 *
 * Run: `npm test` (mocha). Offline.
 */
import { describe, it, beforeEach } from 'mocha'
import assert from 'node:assert/strict'
import * as fs from 'fs'
import * as path from 'path'
import AsterExchange, {
  asterApprovalCoversFee,
  isAsciiSymbol,
  resetAsterExchangeInfoCache,
} from './index'
import {
  ASTER_BUILDER_NOT_APPROVED_REASON,
  ASTER_DEPOSIT_FIRST_REASON,
  ASTER_DUPLICATE_CLIENT_ID_REASON,
  ASTER_MULTI_ASSETS_ISOLATED_REASON,
  ASTER_NO_AGENT_REASON,
  describeAsterRefusal,
} from './errors'
import limitHelper from './limit'
import { verifyAster, ASTER_MAIN_KEY_REASON } from './verify'
import {
  ExchangeIntervals,
  Futures,
  MarginType,
  PositionSide,
  StatusEnum,
} from '../../types'

const FIX = path.join(__dirname, 'fixtures')
type Fixture = {
  method: string
  path: string
  status: number
  body: unknown
  headers?: Record<string, string>
}
const fixture = (name: string): Fixture =>
  JSON.parse(fs.readFileSync(path.join(FIX, `${name}.json`), 'utf8'))

const KEY = '0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318'
const AGENT = '0x2c7536E3605D9C16a7a3D7b1898e529396a65c23'
const USER = '0x63FaC9201494f0bd17B9892B9fae4d52fe3BD377'
const BUILDER = '0x00000000000000000000000000a57e7000000002'

type Call = {
  method: string
  path: string
  query: URLSearchParams
  raw: string
}
type Route = Fixture | ((c: Call) => Fixture | Error)

/** An adapter whose transport serves fixtures by `METHOD path`. */
const makeExchange = (
  routes: Record<string, Route | Route[]>,
  code?: string,
) => {
  const ex = new AsterExchange(
    Futures.usdm,
    USER,
    KEY,
    undefined,
    undefined,
    undefined,
    undefined,
    code,
  )
  const calls: Call[] = []
  let n = 1797260460600000
  ex.client.nonce = async () => n++
  const queues = new Map<string, Route[]>()
  for (const [k, v] of Object.entries(routes)) {
    queues.set(k, Array.isArray(v) ? [...v] : [v])
  }
  ex.client.fetchImpl = async (url, init) => {
    const u = new URL(url)
    const call: Call = {
      method: init.method,
      path: u.pathname,
      query: u.searchParams,
      raw: u.search.slice(1),
    }
    calls.push(call)
    const key = `${init.method} ${u.pathname}`
    const q = queues.get(key)
    if (!q || q.length === 0) {
      throw new Error(`unexpected ${key}`)
    }
    const route = q.length > 1 ? q.shift() : q[0]
    const f = typeof route === 'function' ? route(call) : route
    if (f instanceof Error) throw f
    return {
      status: f.status,
      text: async () => JSON.stringify(f.body),
      headers: {
        forEach: (cb: (v: string, k: string) => void) =>
          Object.entries(f.headers ?? {}).forEach(([k, v]) => cb(v, k)),
      },
    }
  }
  return { ex, calls }
}

const ORDER = {
  symbol: 'BTCUSDT',
  side: 'BUY' as const,
  quantity: 0.001,
  price: 46240.1,
  newClientOrderId: 'gtestmxneh2jxa4z4',
  type: 'LIMIT' as const,
  positionSide: PositionSide.BOTH,
}

beforeEach(() => {
  limitHelper.reset()
  resetAsterExchangeInfoCache()
})

describe('aster adapter: balances', () => {
  it('free + locked = wallet balance for every asset (balance invariant)', async () => {
    const acct = fixture('acct-account')
    const { ex } = makeExchange({ 'GET /fapi/v3/account': acct })
    const res = await ex.getBalance()
    assert.equal(res.status, StatusEnum.ok)
    const assets = (
      acct.body as { assets: { asset: string; walletBalance: string }[] }
    ).assets
    assert.equal(res.data.length, assets.length)
    for (const a of assets) {
      const row = res.data.find((r) => r.asset === a.asset)
      assert.ok(row, a.asset)
      assert.ok(
        Math.abs(row.free + row.locked - parseFloat(a.walletBalance)) < 1e-9,
        `${a.asset}: ${row.free} + ${row.locked} != ${a.walletBalance}`,
      )
    }
    // ASTER and the non-USDT margin assets are reported as their own rows.
    for (const a of ['USDT', 'ASTER', 'USD1', 'USDC']) {
      assert.ok(
        res.data.some((r) => r.asset === a),
        a,
      )
    }
  })

  it('reports the Multi-Assets pooled margin separately (mode read from its own endpoint)', async () => {
    const { ex } = makeExchange({
      'GET /fapi/v3/account': fixture('acct-account'),
      'GET /fapi/v3/multiAssetsMargin': fixture('acct-multiAssets'),
    })
    const res = await ex.getMarginAvailableUsd()
    assert.equal(res.status, StatusEnum.ok)
    // availableBalance 1312.74 over a 1000 USDT wallet: the pooled figure.
    assert.ok(Math.abs(res.data - 1312.73805255) < 1e-6)
    const single = makeExchange({
      'GET /fapi/v3/account': fixture('acct-account'),
      'GET /fapi/v3/multiAssetsMargin': {
        ...fixture('acct-multiAssets'),
        body: { multiAssetsMargin: false },
      },
    })
    assert.equal((await single.ex.getMarginAvailableUsd()).data, null)
  })
})

describe('aster adapter: orders', () => {
  it('places a limit order with params in wire order and maps the answer', async () => {
    const { ex, calls } = makeExchange({
      'POST /fapi/v3/order': fixture('order-limit-new'),
    })
    const res = await ex.openOrder(ORDER)
    assert.equal(res.status, StatusEnum.ok)
    assert.equal(res.data.status, 'NEW')
    assert.equal(res.data.orderId, '2511185311')
    assert.equal(res.data.clientOrderId, 'gtestmxneh2jxa4z4')
    assert.equal(res.data.price, '46240.10')
    const raw = calls[0].raw.split('&signature=')[0]
    assert.equal(
      raw,
      `symbol=BTCUSDT&side=BUY&type=LIMIT&timeInForce=GTC&quantity=0.001&price=46240.1&newClientOrderId=gtestmxneh2jxa4z4&positionSide=BOTH&newOrderRespType=RESULT&user=${USER}&signer=${AGENT}&nonce=1797260460600000`,
    )
  })

  it('sends builder + feeRate iff a builder code is set', async () => {
    const free = makeExchange(
      { 'POST /fapi/v3/order': fixture('order-limit-new') },
      BUILDER,
    )
    await free.ex.openOrder(ORDER)
    assert.equal(free.calls[0].query.get('builder'), BUILDER)
    assert.equal(free.calls[0].query.get('feeRate'), '0.00045')
    // builder/feeRate sit before user/signer/nonce, inside the signed bytes
    assert.match(
      free.calls[0].raw,
      /&newOrderRespType=RESULT&builder=0x[0-9a-f]+&feeRate=0\.00045&user=/,
    )

    const paid = makeExchange({
      'POST /fapi/v3/order': fixture('order-limit-new'),
    })
    await paid.ex.openOrder(ORDER)
    assert.equal(paid.calls[0].query.has('builder'), false)
    assert.equal(paid.calls[0].query.has('feeRate'), false)
  })

  it('sends reduceOnly only in one-way mode (hedge mode refuses it, -1106)', async () => {
    const { ex, calls } = makeExchange({
      'POST /fapi/v3/order': fixture('order-close-reduceOnly'),
      'GET /fapi/v3/userTrades': fixture('userTrades'),
    })
    await ex.openOrder({
      ...ORDER,
      type: 'MARKET',
      side: 'SELL',
      reduceOnly: true,
    })
    assert.equal(calls[0].query.get('reduceOnly'), 'true')
    assert.equal(calls[0].query.has('price'), false)
    assert.equal(calls[0].query.has('timeInForce'), false)
    const hedge = makeExchange({
      'POST /fapi/v3/order': fixture('order-limit-new'),
    })
    await hedge.ex.openOrder({
      ...ORDER,
      positionSide: PositionSide.LONG,
      reduceOnly: true,
    })
    assert.equal(hedge.calls[0].query.has('reduceOnly'), false)
    assert.equal(hedge.calls[0].query.get('positionSide'), 'LONG')
  })

  it('a filled market order carries the fee as charged, in ASTER (F18)', async () => {
    const { ex } = makeExchange({
      'POST /fapi/v3/order': fixture('order-market-new'),
      'GET /fapi/v3/userTrades': fixture('userTrades'),
    })
    const res = await ex.openOrder({ ...ORDER, type: 'MARKET' })
    assert.equal(res.status, StatusEnum.ok)
    assert.equal(res.data.status, 'FILLED')
    assert.equal(res.data.price, '46770.00000')
    assert.equal(res.data.executedQty, '0.001')
    assert.equal(res.data.feePaid, '0.04535793')
    assert.equal(res.data.feeAsset, 'ASTER')
    assert.equal(res.data.fills[0].commissionAsset, 'ASTER')
    assert.equal(res.data.fills[0].tradeId, '188688190')
  })

  it('a resting order reads no trades and reports no fee (never a 0)', async () => {
    const { ex, calls } = makeExchange({
      'GET /fapi/v3/order': fixture('order-query-cancelled'),
    })
    const res = await ex.getOrder({
      symbol: 'BTCUSDT',
      newClientOrderId: 'gtestmxneh2jxa4z4',
    })
    assert.equal(res.status, StatusEnum.ok)
    assert.equal(res.data.status, 'CANCELED')
    assert.equal(res.data.feePaid, undefined)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].query.get('origClientOrderId'), 'gtestmxneh2jxa4z4')
  })

  it('getOrder of a filled order: fee from userTrades; a failed fee read keeps the order', async () => {
    const ok = makeExchange({
      'GET /fapi/v3/order': fixture('order-market-query'),
      'GET /fapi/v3/userTrades': fixture('userTrades'),
    })
    const a = await ok.ex.getOrder({
      symbol: 'BTCUSDT',
      newClientOrderId: 'gtestmxneh8n9eq9k',
    })
    assert.equal(a.data.feeAsset, 'ASTER')
    const bad = makeExchange({
      'GET /fapi/v3/order': fixture('order-market-query'),
      'GET /fapi/v3/userTrades': fixture('order-stranger-signer'),
    })
    const b = await bad.ex.getOrder({
      symbol: 'BTCUSDT',
      newClientOrderId: 'gtestmxneh8n9eq9k',
    })
    assert.equal(b.status, StatusEnum.ok)
    assert.equal(b.data.status, 'FILLED')
    assert.equal(b.data.feePaid, undefined)
  })

  it('cancels by client id and by order id (sent verbatim)', async () => {
    const { ex, calls } = makeExchange({
      'DELETE /fapi/v3/order': fixture('order-cancel'),
    })
    const a = await ex.cancelOrder({
      symbol: 'BTCUSDT',
      newClientOrderId: 'gtestmxneh2jxa4z4',
    })
    assert.equal(a.data.status, 'CANCELED')
    await ex.cancelOrderByOrderIdAndSymbol({
      symbol: 'BTCUSDT',
      orderId: '2511185311',
    })
    assert.equal(calls[1].query.get('orderId'), '2511185311')
  })

  it("an unknown order answers the platform's unknown-order wording", async () => {
    const { ex } = makeExchange({
      'GET /fapi/v3/order': fixture('order-query-unknown'),
    })
    const res = await ex.getOrder({
      symbol: 'BTCUSDT',
      newClientOrderId: 'nope',
    })
    assert.equal(res.status, StatusEnum.notok)
    assert.equal(res.reason, 'Order does not exist.')
  })

  it('open orders: count and list', async () => {
    const { ex } = makeExchange({
      'GET /fapi/v3/openOrders': fixture('openOrders-with-stops'),
    })
    const n = await ex.getAllOpenOrders('BTCUSDT')
    const list = await ex.getAllOpenOrders('BTCUSDT', true)
    assert.equal(n.status, StatusEnum.ok)
    assert.equal(
      n.data,
      (fixture('openOrders-with-stops').body as unknown[]).length,
    )
    assert.equal(list.data.length, n.data)
  })
})

describe('aster adapter: refusal mapping (every captured code)', () => {
  const placeWith = async (name: string, code?: string) => {
    const { ex } = makeExchange({ 'POST /fapi/v3/order': fixture(name) }, code)
    return ex.openOrder(ORDER)
  }
  const cases: [string, (reason: string) => void][] = [
    ['refusal-balance', (r) => assert.equal(r, 'Margin is insufficient.')],
    [
      'refusal-band-buy-above',
      (r) => assert.match(r, /^Limit price can't be higher than 47732\.73$/),
    ],
    [
      'refusal-band-sell-below',
      (r) => assert.match(r, /^Limit price can't be lower than 45860\.87$/),
    ],
    [
      'refusal-min-notional',
      (r) => assert.match(r, /notional must be no smaller than 5\.0/),
    ],
    [
      'refusal-tick',
      (r) =>
        assert.equal(
          r,
          'Precision is over the maximum defined for this asset.',
        ),
    ],
    ['refusal-algo-cap', (r) => assert.equal(r, 'Reach max stop order limit.')],
    // -4015 on a short id = the id is taken: looked up (no route here, so
    // inconclusive) and reported as a duplicate, never in the venue's words
    // (main-app reads those as a format refusal). The over-long-id case is
    // in placement.spec.ts.
    [
      'refusal-duplicate-clientid',
      (r) => {
        assert.ok(r.startsWith(ASTER_DUPLICATE_CLIENT_ID_REASON), r)
        assert.ok(!/client order id is not valid/i.test(r), r)
      },
    ],
    ['refusal-reduceonly-hedge', (r) => assert.match(r, /reduceOnly/)],
    ['refusal-builder-fee-precision', (r) => assert.match(r, /feeRate/)],
    [
      'refusal-builder-not-approved',
      (r) => {
        assert.ok(r.startsWith(ASTER_BUILDER_NOT_APPROVED_REASON))
        assert.match(r.toLowerCase(), /builder fee has not been approved/) // authGuard signature
        assert.match(r, /Cannot found builder config\./)
      },
    ],
    [
      'refusal-builder-fee-over-cap',
      (r) => {
        assert.match(r.toLowerCase(), /builder fee has not been approved/)
        assert.match(r, /Fee rate bigger than builder maxFeeRate config\./)
      },
    ],
    ['order-unfunded', (r) => assert.equal(r, ASTER_DEPOSIT_FIRST_REASON)],
    [
      'order-stranger-signer',
      (r) => {
        assert.equal(r, ASTER_NO_AGENT_REASON)
        assert.match(r.toLowerCase(), /invalid api-key/) // authGuard signature
      },
    ],
  ]
  for (const [name, check] of cases) {
    it(`${name}: refused once, not retried, reason mapped`, async () => {
      const res = await placeWith(name, BUILDER)
      assert.equal(res.status, StatusEnum.notok)
      assert.equal(res.timeProfile.attempts, 1)
      check(res.reason)
    })
  }

  it('-1000 No agent found on a read is the auth class too', async () => {
    const { ex } = makeExchange({
      'GET /fapi/v3/account': fixture('balance-removed'),
    })
    const res = await ex.getBalance()
    assert.equal(res.reason, ASTER_NO_AGENT_REASON)
  })

  it('-1000 Nonce used is retried with a fresh nonce, then succeeds', async () => {
    const nonceUsed: Fixture = {
      method: 'POST',
      path: '/fapi/v3/order',
      status: 400,
      body: { code: -1000, msg: 'Nonce used' },
    }
    const { ex, calls } = makeExchange({
      'POST /fapi/v3/order': [nonceUsed, fixture('order-limit-new')],
    })
    const res = await ex.openOrder(ORDER)
    assert.equal(res.status, StatusEnum.ok)
    assert.equal(calls.length, 2)
    assert.notEqual(calls[0].query.get('nonce'), calls[1].query.get('nonce'))
    assert.notEqual(
      calls[0].query.get('signature'),
      calls[1].query.get('signature'),
    )
  })

  it('-1000 is classified by message, never by code alone', () => {
    assert.equal(describeAsterRefusal(-1000, 'Nonce used').retry, true)
    assert.equal(describeAsterRefusal(-1000, 'No agent found').retry, false)
    assert.equal(describeAsterRefusal(-1000, 'Something else').retry, false)
    assert.equal(
      describeAsterRefusal(-1000, 'Something else').reason,
      'Something else',
    )
  })

  it('a placement whose answer was lost is looked up before it is re-sent', async () => {
    const { ex, calls } = makeExchange({
      'POST /fapi/v3/order': () => new Error('socket hang up'),
      'GET /fapi/v3/order': fixture('order-limit-new'),
    })
    // no real sleep in the test
    ;(ex as unknown as { retry: number }).retry = 3
    const res = await withNoSleep(() => ex.openOrder(ORDER))
    assert.equal(res.status, StatusEnum.ok)
    assert.equal(res.data.orderId, '2511185311')
    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.path}`),
      ['POST /fapi/v3/order', 'GET /fapi/v3/order'],
    )
  })

  it('isolated margin under Multi-Assets mode: a clear, non-retried instruction', async () => {
    const { ex } = makeExchange({
      'POST /fapi/v3/marginType': fixture('order-marginType'),
    })
    const res = await ex.futures_changeMarginType(
      'BTCUSDT',
      MarginType.ISOLATED,
      5,
    )
    assert.equal(res.status, StatusEnum.notok)
    assert.equal(res.reason, ASTER_MULTI_ASSETS_ISOLATED_REASON)
    assert.equal(res.timeProfile.attempts, 1)
  })

  it('-4046 keeps Binance\'s "No need to change margin" wording main-app skips on', async () => {
    const { ex } = makeExchange({
      'POST /fapi/v3/marginType': fixture('order-marginType-back'),
    })
    const res = await ex.futures_changeMarginType(
      'BTCUSDT',
      MarginType.CROSSED,
      5,
    )
    assert.match(res.reason, /No need to change margin/)
  })
})

describe('aster adapter: market data', () => {
  it('drops non-ASCII and non-trading symbols from exchange info (testnet)', async () => {
    const info = fixture('testnet-exchangeInfo')
    const { ex } = makeExchange({ 'GET /fapi/v3/exchangeInfo': info })
    const res = await ex.getAllExchangeInfo()
    assert.equal(res.status, StatusEnum.ok)
    const syms = (
      info.body as { symbols: { symbol: string; status: string }[] }
    ).symbols
    assert.ok(syms.some((s) => !isAsciiSymbol(s.symbol)))
    assert.ok(res.data.every((p) => isAsciiSymbol(p.pair)))
    assert.equal(
      res.data.length,
      syms.filter((s) => s.status === 'TRADING' && isAsciiSymbol(s.symbol))
        .length,
    )
  })

  it('maps filters, quote assets and classes on the mainnet sample', async () => {
    const { ex } = makeExchange({
      'GET /fapi/v3/exchangeInfo': fixture('mainnet-exchangeInfo-sample'),
    })
    const res = await ex.getAllExchangeInfo()
    const by = new Map(res.data.map((p) => [p.pair, p]))
    for (const s of [
      '币安人生USDT',
      '我踏马来了USDT',
      '龙虾USDT',
      '牛来USDT',
      '哈基米USDT',
    ]) {
      assert.equal(by.has(s), false, s)
    }
    const btc = by.get('BTCUSDT')
    assert.equal(btc.quoteAsset.name, 'USDT')
    assert.equal(btc.quoteAsset.minAmount, 5)
    assert.equal(btc.maxOrders, 200)
    assert.ok(btc.baseAsset.step > 0)
    assert.ok(btc.priceMultiplier.up > 1 && btc.priceMultiplier.down < 1)
    assert.equal(btc.deliveryTime, undefined) // perpetual
    assert.equal(by.get('BTCUSD1')?.quoteAsset.name, 'USD1')
    assert.equal(by.get('BTCU')?.quoteAsset.name, 'U')
    assert.equal(by.get('AAPLUSDT')?.assetClass, 'stock')
    assert.equal(by.get('QQQUSDT')?.assetClass, 'etf')
    assert.equal(by.get('XAUUSDT')?.assetClass, 'commodity')
    assert.equal(by.has('MBLUSDT'), false) // PENDING_TRADING
  })

  it('single-symbol exchange info and an unknown symbol', async () => {
    const { ex } = makeExchange({
      'GET /fapi/v3/exchangeInfo': fixture('mainnet-exchangeInfo-sample'),
    })
    const ok = await ex.getExchangeInfo('ETHUSDT')
    assert.equal(ok.status, StatusEnum.ok)
    assert.equal(ok.data.baseAsset.name, 'ETH')
    const bad = await ex.getExchangeInfo('牛来USDT')
    assert.equal(bad.status, StatusEnum.notok)
  })

  it('prices skip non-ASCII symbols', async () => {
    const { ex } = makeExchange({
      'GET /fapi/v3/ticker/price': fixture('testnet-tickerPrice'),
    })
    const res = await ex.getAllPrices()
    assert.equal(res.status, StatusEnum.ok)
    assert.ok(res.data.length > 0)
    assert.ok(res.data.every((p) => isAsciiSymbol(p.pair) && p.price > 0))
  })

  it('candles map the kline shape', async () => {
    const { ex, calls } = makeExchange({
      'GET /fapi/v3/klines': fixture('mainnet-klines'),
    })
    const res = await ex.getCandles(
      'BTCUSDT',
      ExchangeIntervals.oneH,
      undefined,
      undefined,
      2,
    )
    assert.equal(res.status, StatusEnum.ok)
    assert.deepEqual(res.data[0], {
      open: '46839.5',
      close: '46868.5',
      high: '46958.8',
      low: '46787.7',
      time: 1797242400000,
      volume: '168.798',
    })
    assert.equal(calls[0].query.get('limit'), '2')
  })

  it('a range with no count is paged at 1500 bars with no gaps', async () => {
    const step = 60_000
    const from = 1797000000000
    const to = from + 4000 * step
    const { ex, calls } = makeExchange({
      'GET /fapi/v3/klines': (c) => {
        const s = +c.query.get('startTime')
        const e = +c.query.get('endTime')
        const limit = +c.query.get('limit')
        const rows = []
        for (let t = s; t <= e && rows.length < limit; t += step) {
          rows.push([t, '1', '2', '0.5', '1.5', '10'])
        }
        return {
          method: 'GET',
          path: '/fapi/v3/klines',
          status: 200,
          body: rows,
        }
      },
    })
    const res = await ex.getCandles('BTCUSDT', ExchangeIntervals.oneM, from, to)
    assert.equal(res.status, StatusEnum.ok)
    assert.equal(res.data.length, 4001)
    for (let i = 1; i < res.data.length; i++) {
      assert.equal(res.data[i].time - res.data[i - 1].time, step)
    }
    assert.ok(calls.every((c) => +c.query.get('limit') === 1500))
  })
})

describe('aster adapter: settings, fees, builder', () => {
  it('leverage, hedge read/write', async () => {
    const { ex, calls } = makeExchange({
      'POST /fapi/v3/leverage': fixture('order-leverage'),
      'GET /fapi/v3/positionSide/dual': fixture('acct-positionSide'),
      'POST /fapi/v3/positionSide/dual': fixture('hedge-on'),
    })
    assert.equal((await ex.futures_changeLeverage('BTCUSDT', 5)).data, 5)
    assert.equal((await ex.futures_getHedge()).data, false)
    assert.equal((await ex.futures_setHedge(true)).data, true)
    assert.equal(calls[2].query.get('dualSidePosition'), 'true')
  })

  it('positions come from the account endpoint, filtered by symbol', async () => {
    const { ex } = makeExchange({
      'GET /fapi/v3/account': fixture('acct-account'),
    })
    const all = await ex.futures_getPositions()
    const one = await ex.futures_getPositions('BTCUSDT')
    assert.ok(all.data.length > 1)
    assert.ok(one.data.every((p) => p.symbol === 'BTCUSDT'))
    assert.equal(typeof all.data[0].positionAmt, 'string')
  })

  it('user fees add the builder fee only when a code is set', async () => {
    const paid = makeExchange({
      'GET /fapi/v3/commissionRate': fixture('acct-commission'),
    })
    const p = await paid.ex.getUserFees('BTCUSDT')
    assert.equal(p.data.maker, 0)
    assert.equal(p.data.taker, 0.0004)
    const free = makeExchange(
      { 'GET /fapi/v3/commissionRate': fixture('acct-commission') },
      BUILDER,
    )
    const f = await free.ex.getUserFees('BTCUSDT')
    assert.equal(f.data.maker, 0.00045)
    assert.ok(Math.abs(f.data.taker - 0.00085) < 1e-12)
  })

  it('getAllUserFees applies one account rate (+ builder) to every listed pair', async () => {
    const { ex } = makeExchange(
      {
        'GET /fapi/v3/exchangeInfo': fixture('mainnet-exchangeInfo-sample'),
        'GET /fapi/v3/commissionRate': fixture('acct-commission'),
      },
      BUILDER,
    )
    const res = await ex.getAllUserFees()
    assert.equal(res.status, StatusEnum.ok)
    assert.ok(res.data.length > 5)
    assert.ok(res.data.every((x) => x.maker === 0.00045))
  })

  it('getAffiliate: approved builder with maxFeeRate >= fee → true', async () => {
    // P0 approval for a test builder at maxFeeRate 0.0005 (a JSON number).
    const approvals = fixture('builder-user-get').body as {
      builderAddress: string
      maxFeeRate: number
    }[]
    const builder = approvals[0].builderAddress
    const { ex } = makeExchange(
      { 'GET /fapi/v3/builder': fixture('builder-user-get') },
      builder,
    )
    assert.equal((await ex.getAffiliate(builder)).data, true)
    assert.equal(
      asterApprovalCoversFee(
        approvals,
        builder.toUpperCase().replace('0X', '0x'),
      ),
      true,
    )
    assert.equal(asterApprovalCoversFee(approvals, builder, 0.0006), false)
    assert.equal(asterApprovalCoversFee(approvals, BUILDER), false)
    assert.equal(
      asterApprovalCoversFee(
        [{ builderAddress: builder, maxFeeRate: '0.00045' }],
        builder,
      ),
      true,
    )
  })

  it('getAffiliate: no approvals → false; no builder at all → false without a call', async () => {
    const { ex } = makeExchange(
      { 'GET /fapi/v3/builder': fixture('getBuilder-user') },
      BUILDER,
    )
    assert.equal((await ex.getAffiliate(BUILDER)).data, false)
    const none = makeExchange({})
    assert.equal((await none.ex.getAffiliate('')).data, false)
    assert.equal(none.calls.length, 0)
  })

  it('key permissions come from the agent list', async () => {
    const agents = fixture('getAgents')
    ;(agents.body as { agentAddress: string }[])[0].agentAddress = AGENT
    const { ex } = makeExchange({ 'GET /fapi/v3/agent': agents })
    const perms = await ex.getKeyPermissions()
    assert.equal(perms.withdraw, 'no')
    assert.equal(perms.ipRestricted, 'no')
  })
})

describe('aster verify', () => {
  it('refuses a bad wallet address, a non-key, and the main wallet key', async () => {
    assert.equal((await verifyAster('nope', KEY)).status, false)
    assert.equal((await verifyAster(USER, 'nope')).status, false)
    const own = await verifyAster(AGENT, KEY)
    assert.equal(own.status, false)
    assert.equal(own.reason, ASTER_MAIN_KEY_REASON)
  })
})

/** Run `fn` with the module's sleeps short-circuited. */
async function withNoSleep<T>(fn: () => Promise<T>): Promise<T> {
  const st = global.setTimeout
  ;(global as unknown as { setTimeout: unknown }).setTimeout = ((
    cb: () => void,
  ) => st(cb, 0)) as unknown
  try {
    return await fn()
  } finally {
    global.setTimeout = st
  }
}
