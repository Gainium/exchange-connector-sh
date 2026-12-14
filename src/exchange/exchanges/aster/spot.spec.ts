process.env.NODE_ENV = 'testing'

/**
 * AsterSpotExchange against REAL Aster spot answers (L0). The fake transport
 * serves bodies captured from the live testnet spot API (`./fixtures/spot-*`,
 * wallet addresses replaced by placeholders). Two bodies are not captured
 * yet and come from Aster's published spot docs (`spot-doc-*`, marked as such
 * in the file): a placed order and a trade row. Spot builder refusal text is
 * the docs' wording too. Everything else is a live answer.
 *
 * Run: `npm test` (mocha). Offline.
 */
import { describe, it, beforeEach, afterEach } from 'mocha'
import assert from 'node:assert/strict'
import * as fs from 'fs'
import * as path from 'path'
import AsterSpotExchange, {
  ASTER_SPOT_BUILDER_FEE,
  ASTER_SPOT_TESTNET_BUILDER_FEE,
  asterSpotBuilderFee,
  ASTER_SPOT_PATHS,
  isAsterSpotListed,
  isAsterSpotSymbolName,
} from './spot'
import AsterExchange, {
  asterApprovalCoversFee,
  AsterSymbol,
  resetAsterExchangeInfoCache,
} from './index'
import {
  ASTER_BUILDER_NOT_APPROVED_REASON,
  ASTER_DEPOSIT_FIRST_REASON,
  ASTER_SPOT_NOT_PERMITTED_REASON,
  describeAsterRefusal,
} from './errors'
import limitHelper, { asterSpotLimit } from './limit'
import {
  ASTER_SPOT_NOT_ALLOWED_REASON,
  ASTER_AGENT_NOT_LISTED_REASON,
  verifyAster,
} from './verify'
import { signAsterMessage, ASTER_TESTNET_CHAIN_ID } from './asterClient'
import { ExchangeIntervals, Futures, MarginType, StatusEnum } from '../../types'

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

// Well-known throwaway test key (ethers' docs vector). Never a real wallet.
const KEY = '0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318'
const AGENT = '0x2c7536E3605D9C16a7a3D7b1898e529396a65c23'
const USER = '0x63FaC9201494f0bd17B9892B9fae4d52fe3BD377'
/** The builder address arrives as `code` (the broker-code row); a placeholder here. */
const BUILDER = '0x000000000000000000000000000000a57e700003'
/** The agent placeholder used in the captured fixtures. */
const FIXTURE_AGENT = '0x000000000000000000000000000000a57e700001'

type Call = {
  method: string
  host: string
  path: string
  query: URLSearchParams
  raw: string
}
type Route = Fixture | ((c: Call) => Fixture | Error)

const respond = (f: Fixture) => ({
  status: f.status,
  text: async () => JSON.stringify(f.body),
  headers: {
    forEach: (cb: (v: string, k: string) => void) =>
      Object.entries(f.headers ?? {}).forEach(([k, v]) => cb(v, k)),
  },
})

/** A transport serving fixtures by `METHOD path`, for both hosts. */
const transport = (routes: Record<string, Route | Route[]>, calls: Call[]) => {
  const queues = new Map<string, Route[]>()
  for (const [k, v] of Object.entries(routes)) {
    queues.set(k, Array.isArray(v) ? [...v] : [v])
  }
  return async (url: string, init: { method: string }) => {
    const u = new URL(url)
    const call: Call = {
      method: init.method,
      host: u.host,
      path: u.pathname,
      query: u.searchParams,
      raw: u.search.slice(1),
    }
    calls.push(call)
    const key = `${init.method} ${u.pathname}`
    const q = queues.get(key)
    if (!q || q.length === 0) throw new Error(`unexpected ${key}`)
    const route = q.length > 1 ? q.shift() : q[0]
    const f = typeof route === 'function' ? route(call) : route
    if (f instanceof Error) throw f
    return respond(f)
  }
}

const makeSpot = (routes: Record<string, Route | Route[]>, code?: string) => {
  const ex = new AsterSpotExchange(
    Futures.null,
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
  const nonce = async () => n++
  ex.client.nonce = nonce
  ex.futuresClient.nonce = nonce
  const fetchImpl = transport(routes, calls)
  ex.client.fetchImpl = fetchImpl
  ex.futuresClient.fetchImpl = fetchImpl
  return { ex, calls }
}

/** The fixture's agent list with the placeholder agent swapped for ours. */
const agentsWith = (spot: boolean): Fixture => {
  const f = fixture('spot-agents')
  const rows = (f.body as Record<string, unknown>[]).map((a) =>
    a.agentAddress === FIXTURE_AGENT
      ? { ...a, agentAddress: AGENT, canSpotTrade: spot }
      : a,
  )
  return { ...f, body: rows }
}

const ORDER = {
  symbol: 'ASTERUSDT',
  side: 'BUY' as const,
  quantity: 20,
  price: 0.6,
  newClientOrderId: 'gtestspot0001',
  type: 'LIMIT' as const,
}

beforeEach(() => {
  asterSpotLimit.reset()
  limitHelper.reset()
  resetAsterExchangeInfoCache()
})

describe('aster spot: hosts, signing, nonce', () => {
  it('trades on the spot host and reads the agent list on the futures host, one signer', () => {
    const { ex } = makeSpot({})
    assert.match(ex.client.host, /^https:\/\/sapi\.asterdex/)
    assert.match(ex.futuresClient.host, /^https:\/\/fapi\.asterdex/)
    assert.equal(ex.client.signer, AGENT)
    // one signer → one per-agent nonce floor for both legs
    assert.equal(ex.futuresClient.signer, ex.client.signer)
  })

  it('signs the exact query sent: params, then user/signer/nonce, then the signature', async () => {
    const { ex, calls } = makeSpot({
      'GET /api/v3/account': fixture('spot-account'),
    })
    await ex.getBalance()
    const c = calls[0]
    assert.equal(c.path, '/api/v3/account')
    const [unsigned, sig] = c.raw.split('&signature=')
    assert.equal(
      unsigned,
      `user=${USER}&signer=${AGENT}&nonce=1797260460600000`,
    )
    assert.equal(sig, await signAsterMessage(KEY, unsigned, ex.client.chainId))
  })

  it('testnet signatures use chain 714 on spot too', async () => {
    const prev = process.env.ASTERENV
    process.env.ASTERENV = 'demo'
    try {
      const ex = new AsterSpotExchange(Futures.null, USER, KEY)
      assert.equal(ex.client.chainId, ASTER_TESTNET_CHAIN_ID)
      assert.equal(ex.client.host, 'https://sapi.asterdex-testnet.com')
    } finally {
      if (prev === undefined) delete process.env.ASTERENV
      else process.env.ASTERENV = prev
    }
  })
})

describe('aster spot: exchange info and market data', () => {
  it('lists ordinary pairs only: no UP_DOWN / EVENT outcome markets, none pending', async () => {
    const { ex, calls } = makeSpot({
      'GET /api/v3/exchangeInfo': fixture('spot-exchangeInfo-sample'),
    })
    const res = await ex.getAllExchangeInfo()
    assert.equal(res.status, StatusEnum.ok)
    if (res.status !== StatusEnum.ok) return
    assert.deepEqual(res.data.map((p) => p.pair).sort(), [
      'ASTERUSDT',
      'BTCUSDT',
      'ETHUSDT',
    ])
    assert.equal(calls[0].path, ASTER_SPOT_PATHS.exchangeInfo)
    const btc = res.data.find((p) => p.pair === 'BTCUSDT')!
    assert.equal(btc.baseAsset.name, 'BTC')
    assert.equal(btc.baseAsset.step, 0.00001)
    assert.equal(btc.quoteAsset.name, 'USDT')
    assert.equal(btc.quoteAsset.minAmount, 5)
    assert.equal(btc.maxOrders, 200)
    assert.equal(btc.priceAssetPrecision, 2)
    assert.equal(btc.deliveryTime, undefined)
    assert.deepEqual(btc.priceMultiplier, { up: 5, down: 0.2, decimals: 1 })
  })

  it('an outcome market is refused by name even when its symbolType says ordinary', () => {
    const syms = (
      fixture('spot-exchangeInfo-sample').body as { symbols: AsterSymbol[] }
    ).symbols
    const algeria = syms.find((s) => s.symbol.startsWith('EVENT4_ALGERIA'))!
    assert.equal(algeria.symbolType, 0)
    assert.equal(isAsterSpotListed(algeria), false)
    for (const s of syms.filter((x) => x.symbol.includes('_UP_DOWN_'))) {
      assert.equal(isAsterSpotListed(s), false)
    }
    assert.equal(isAsterSpotSymbolName('BTCUSDT'), true)
    assert.equal(isAsterSpotSymbolName('龙虾USDT'), false)
  })

  it('a listed symbol gives its info; an outcome market reads as an invalid symbol', async () => {
    const { ex } = makeSpot({
      'GET /api/v3/exchangeInfo': fixture('spot-exchangeInfo-sample'),
    })
    assert.equal((await ex.getExchangeInfo('ASTERUSDT')).status, StatusEnum.ok)
    const ud = (
      fixture('spot-exchangeInfo-sample').body as { symbols: AsterSymbol[] }
    ).symbols.find((s) => s.symbol.includes('_UP_DOWN_'))!.symbol
    const bad = await ex.getExchangeInfo(ud)
    assert.equal(bad.status, StatusEnum.notok)
    assert.match(`${bad.reason}`, /Invalid symbol/)
  })

  it('prices drop outcome markets', async () => {
    const { ex, calls } = makeSpot({
      'GET /api/v3/ticker/price': fixture('spot-tickerPrice-all'),
    })
    const res = await ex.getAllPrices()
    assert.equal(res.status, StatusEnum.ok)
    if (res.status !== StatusEnum.ok) return
    assert.ok(res.data.length > 0)
    assert.ok(res.data.every((p) => !p.pair.includes('_')))
    assert.equal(calls[0].host.startsWith('sapi.'), true)
  })

  it('latest price and book ticker read the spot host', async () => {
    const { ex } = makeSpot({
      'GET /api/v3/ticker/price': fixture('spot-tickerPrice'),
      'GET /api/v3/ticker/bookTicker': fixture('spot-bookTicker'),
    })
    const p = await ex.latestPrice('BTCUSDT')
    assert.equal(p.status, StatusEnum.ok)
    assert.equal(p.data, 46818.24)
    const bt = await ex.bookTicker('BTCUSDT')
    assert.equal(bt.status, StatusEnum.ok)
    assert.equal(bt.data?.bid, 46817.78)
    assert.equal(bt.data?.ask, 46818.24)
  })

  it('candles: one call asks for at most 1500 (spot refuses 1501+)', async () => {
    const { ex, calls } = makeSpot({
      'GET /api/v3/klines': fixture('spot-klines'),
    })
    const res = await ex.getCandles(
      'BTCUSDT',
      ExchangeIntervals.oneM,
      undefined,
      undefined,
      2000,
    )
    assert.equal(res.status, StatusEnum.ok)
    assert.equal(calls[0].query.get('limit'), '1500')
    assert.equal(res.data?.[0].open, '48091.85')
    assert.equal(
      (fixture('spot-refusal-klines-limit').body as { code: number }).code,
      -1130,
    )
  })

  it('aggregated trades map as on perps', async () => {
    const { ex } = makeSpot({
      'GET /api/v3/aggTrades': fixture('spot-aggTrades'),
    })
    const res = await ex.getTrades('BTCUSDT')
    assert.equal(res.status, StatusEnum.ok)
    assert.equal(res.data?.[0].price, '46817.78')
  })
})

describe('aster spot: account and fees', () => {
  it('balances are the spot account rows, free + locked as the venue gives them', async () => {
    const { ex } = makeSpot({ 'GET /api/v3/account': fixture('spot-account') })
    const res = await ex.getBalance()
    assert.equal(res.status, StatusEnum.ok)
    assert.deepEqual(res.data, [{ asset: 'USDT', free: 50, locked: 0 }])
  })

  it('fees: venue rate, plus the spot builder fee when a builder is set', async () => {
    const plain = makeSpot({
      'GET /api/v3/commissionRate': fixture('spot-commissionRate'),
    })
    const a = await plain.ex.getUserFees('ASTERUSDT')
    assert.equal(a.data?.maker, 0.0004)
    assert.equal(a.data?.taker, 0.001)
    const free = makeSpot(
      { 'GET /api/v3/commissionRate': fixture('spot-commissionRate') },
      BUILDER,
    )
    const b = await free.ex.getUserFees('ASTERUSDT')
    assert.ok(
      Math.abs(b.data!.taker - (0.001 + ASTER_SPOT_BUILDER_FEE)) < 1e-12,
    )
  })

  it('the deposit gate (-5050) reads as "deposit to Aster first"', async () => {
    const { ex } = makeSpot({
      'GET /api/v3/account': fixture('spot-refusal-deposit-first'),
    })
    const res = await ex.getBalance()
    assert.equal(res.status, StatusEnum.notok)
    assert.equal(res.reason, ASTER_DEPOSIT_FIRST_REASON)
  })

  it('futures-only methods are not supported on spot', async () => {
    const { ex, calls } = makeSpot({})
    for (const r of [
      await ex.futures_getPositions(),
      await ex.futures_changeLeverage('BTCUSDT', 2),
      await ex.futures_changeMarginType('BTCUSDT', MarginType.CROSSED, 1),
      await ex.futures_getHedge(),
      await ex.getFundingRateHistory(),
    ]) {
      assert.equal(r.status, StatusEnum.notok)
      assert.match(`${r.reason}`, /not supported/)
    }
    const margin = await ex.getMarginAvailableUsd()
    assert.equal(margin.data, null)
    assert.equal(calls.length, 0)
  })
})

describe('aster spot: orders', () => {
  it('LIMIT: spot params in wire order; no perps-only params; builder only with a code', async () => {
    const { ex, calls } = makeSpot({
      'POST /api/v3/order': fixture('spot-doc-order-new'),
    })
    const res = await ex.openOrder({ ...ORDER, reduceOnly: true })
    assert.equal(res.status, StatusEnum.ok)
    assert.equal(res.data?.status, 'NEW')
    assert.equal(res.data?.clientOrderId, 'gtestspot0001')
    const keys = [...calls[0].query.keys()]
    assert.deepEqual(keys, [
      'symbol',
      'side',
      'type',
      'timeInForce',
      'quantity',
      'price',
      'newClientOrderId',
      'user',
      'signer',
      'nonce',
      'signature',
    ])
  })

  it('with a builder code: builder + feeRate 0.0007 before user/signer/nonce', async () => {
    const { ex, calls } = makeSpot(
      { 'POST /api/v3/order': fixture('spot-doc-order-new') },
      BUILDER,
    )
    await ex.openOrder(ORDER)
    const q = calls[0].query
    assert.equal(q.get('builder'), BUILDER)
    assert.equal(q.get('feeRate'), '0.0007')
    const keys = [...q.keys()]
    assert.equal(keys.indexOf('feeRate'), keys.indexOf('builder') + 1)
    assert.ok(keys.indexOf('feeRate') < keys.indexOf('user'))
  })

  it('MARKET: base quantity, no price, no timeInForce', async () => {
    const { ex, calls } = makeSpot({
      'POST /api/v3/order': fixture('spot-doc-order-new'),
    })
    await ex.openOrder({ ...ORDER, type: 'MARKET' })
    const q = calls[0].query
    assert.equal(q.get('type'), 'MARKET')
    assert.equal(q.get('quantity'), '20')
    assert.equal(q.has('price'), false)
    assert.equal(q.has('timeInForce'), false)
    assert.equal(q.has('quoteOrderQty'), false)
  })

  it('an agent without spot permission (-2015) → "cannot trade spot", carrying the auth-guard phrase', async () => {
    const { ex } = makeSpot({
      'POST /api/v3/order': fixture('spot-refusal-perp-only-agent'),
    })
    const res = await ex.openOrder(ORDER)
    assert.equal(res.status, StatusEnum.notok)
    assert.equal(res.reason, ASTER_SPOT_NOT_PERMITTED_REASON)
    assert.match(`${res.reason}`, /Invalid API-key/)
  })

  it('order lookup: unknown order is Aster\'s own "Order does not exist."', async () => {
    const { ex, calls } = makeSpot({
      'GET /api/v3/order': fixture('spot-refusal-unknown-order'),
    })
    const res = await ex.getOrder({
      symbol: 'ASTERUSDT',
      newClientOrderId: 'gnope',
    })
    assert.equal(res.status, StatusEnum.notok)
    assert.equal(res.reason, 'Order does not exist.')
    assert.equal(calls[0].query.get('origClientOrderId'), 'gnope')
  })

  it('a filled order carries the fee from its trades, in the asset charged (ASTER)', async () => {
    const filled = fixture('spot-doc-order-new')
    filled.body = {
      ...(filled.body as object),
      orderId: 123456790,
      status: 'FILLED',
      executedQty: '20',
      cumQuote: '12',
      avgPrice: '0.6',
    }
    const { ex, calls } = makeSpot({
      'POST /api/v3/order': filled,
      'GET /api/v3/userTrades': fixture('spot-doc-userTrades'),
    })
    const res = await ex.openOrder(ORDER)
    assert.equal(res.status, StatusEnum.ok)
    assert.equal(res.data?.status, 'FILLED')
    assert.equal(res.data?.fills?.[0].commissionAsset, 'ASTER')
    assert.equal(calls[1].path, '/api/v3/userTrades')
    assert.equal(calls[1].query.get('orderId'), '123456790')
  })

  it('cancel goes to the spot order path', async () => {
    const cancelled = fixture('spot-doc-order-new')
    cancelled.body = { ...(cancelled.body as object), status: 'CANCELED' }
    const { ex, calls } = makeSpot({ 'DELETE /api/v3/order': cancelled })
    const res = await ex.cancelOrder({
      symbol: 'ASTERUSDT',
      newClientOrderId: 'gtestspot0001',
    })
    assert.equal(res.data?.status, 'CANCELED')
    assert.equal(calls[0].host.startsWith('sapi.'), true)
  })
})

describe('aster spot: refusal classes', () => {
  it('spot builder refusals (worded, no own code) → builder not approved', () => {
    for (const m of [
      'Builder not found',
      "Fee rate exceeds user's authorization",
    ]) {
      const r = describeAsterRefusal(-1000, m, 400, undefined, 'spot')
      assert.equal(r.retry, false)
      assert.ok(r.reason.startsWith(ASTER_BUILDER_NOT_APPROVED_REASON))
    }
  })

  it('-2015 is rewritten on spot only; perps keep the venue text', () => {
    const m = 'Invalid API-key, IP, or permissions for action'
    assert.equal(
      describeAsterRefusal(-2015, m, 401, undefined, 'spot').reason,
      ASTER_SPOT_NOT_PERMITTED_REASON,
    )
    assert.equal(describeAsterRefusal(-2015, m, 401).reason, m)
  })

  it('spot balance refusal passes through verbatim (main-app matches "balance")', () => {
    const r = describeAsterRefusal(
      -2018,
      'Balance is insufficient.',
      400,
      undefined,
      'spot',
    )
    assert.equal(r.reason, 'Balance is insufficient.')
    assert.equal(r.retry, false)
  })

  it('Nonce used on spot is retried, as on perps', () => {
    assert.equal(
      describeAsterRefusal(-1000, 'Nonce used', 400, undefined, 'spot').retry,
      true,
    )
  })
})

describe('aster spot: builder approval', () => {
  it('getAffiliate reads GET /api/v3/builder and compares with the SPOT fee', async () => {
    const { ex, calls } = makeSpot(
      { 'GET /api/v3/builder': fixture('spot-builder-approved') },
      BUILDER,
    )
    // a testnet-capped approval (0.0001) does not cover the mainnet 0.0007
    const res = await ex.getAffiliate(BUILDER)
    assert.equal(res.status, StatusEnum.ok)
    assert.equal(res.data, false)
    assert.equal(calls[0].path, '/api/v3/builder')
    const rows = fixture('spot-builder-approved').body as {
      builderAddress: string
      maxFeeRate: number
    }[]
    assert.equal(asterApprovalCoversFee(rows, BUILDER, 0.0001), true)
    assert.equal(
      asterApprovalCoversFee(rows, BUILDER, ASTER_SPOT_BUILDER_FEE),
      false,
    )
  })

  it('no spot approval → false', async () => {
    const { ex } = makeSpot(
      { 'GET /api/v3/builder': fixture('spot-builder-none') },
      BUILDER,
    )
    assert.equal((await ex.getAffiliate(BUILDER)).data, false)
  })

  it('there is no builder-side approved list for spot', async () => {
    const { ex, calls } = makeSpot({})
    const res = await ex.getBuilderApprovedUsers()
    assert.equal(res.status, StatusEnum.notok)
    assert.match(`${res.reason}`, /not supported/)
    assert.equal(calls.length, 0)
  })

  it('the spot fee follows ASTERENV: 0.0001 on testnet, 0.0007 on mainnet; perps unchanged', async () => {
    assert.equal(asterSpotBuilderFee(false), ASTER_SPOT_BUILDER_FEE)
    assert.equal(asterSpotBuilderFee(true), ASTER_SPOT_TESTNET_BUILDER_FEE)
    const prev = process.env.ASTERENV
    process.env.ASTERENV = 'demo'
    try {
      const mk = (Cls: typeof AsterSpotExchange | typeof AsterExchange) =>
        new Cls(
          Cls === AsterExchange ? Futures.usdm : Futures.null,
          USER,
          KEY,
          undefined,
          undefined,
          undefined,
          undefined,
          BUILDER,
        )
      const spot = mk(AsterSpotExchange)
      assert.equal(spot.builderParams().feeRate, '0.0001')
      assert.equal(spot.builderFee, 0.0001)
      assert.equal(mk(AsterExchange).builderParams().feeRate, '0.00045')
      // on testnet the captured 0.0001 approval covers our fee
      const fetchImpl = transport(
        { 'GET /api/v3/builder': fixture('spot-builder-approved') },
        [],
      )
      spot.client.fetchImpl = fetchImpl
      let n = 1797260460600000
      spot.client.nonce = async () => n++
      assert.equal((await spot.getAffiliate(BUILDER)).data, true)
    } finally {
      if (prev === undefined) delete process.env.ASTERENV
      else process.env.ASTERENV = prev
    }
  })

  it('perps keep their own fee (spot constant does not leak)', () => {
    const perps = new AsterExchange(
      Futures.usdm,
      USER,
      KEY,
      undefined,
      undefined,
      undefined,
      undefined,
      BUILDER,
    )
    assert.equal(perps.builderParams().feeRate, '0.00045')
    const spot = new AsterSpotExchange(
      Futures.null,
      USER,
      KEY,
      undefined,
      undefined,
      undefined,
      undefined,
      BUILDER,
    )
    assert.equal(spot.builderParams().feeRate, '0.0007')
    assert.deepEqual(
      new AsterSpotExchange(Futures.null, USER, KEY).builderParams(),
      {},
    )
  })
})

describe('aster spot: agent list and limits', () => {
  it('getAgents signs on the futures host and returns the spot flag', async () => {
    const { ex, calls } = makeSpot({ 'GET /fapi/v3/agent': agentsWith(true) })
    const res = await ex.getAgents()
    assert.equal(res.status, StatusEnum.ok)
    assert.equal(calls[0].host.startsWith('fapi.'), true)
    assert.equal(
      res.data?.find((a) => a.agentAddress === AGENT)?.canSpotTrade,
      true,
    )
  })

  it('spot calls use the spot limiter, never the futures one', async () => {
    const { ex } = makeSpot({ 'GET /api/v3/account': fixture('spot-account') })
    await ex.getBalance()
    assert.ok(asterSpotLimit.getUsage()[0].value > 0)
    assert.equal(limitHelper.getUsage()[0].value, 0)
  })
})

describe('aster spot: verify', () => {
  const realFetch = global.fetch
  const serve = (routes: Record<string, Route | Route[]>) => {
    const calls: Call[] = []
    const t = transport(routes, calls)
    ;(global as unknown as { fetch: unknown }).fetch = (
      url: string,
      init: { method: string },
    ) => t(url, init)
    return calls
  }
  afterEach(() => {
    global.fetch = realFetch
  })

  it('an agent with canSpotTrade passes', async () => {
    const calls = serve({
      'GET /api/v3/account': fixture('spot-account'),
      'GET /fapi/v3/agent': agentsWith(true),
    })
    const res = await verifyAster(USER, KEY, undefined, 'spot')
    assert.equal(res.status, true)
    assert.equal(calls[0].path, '/api/v3/account')
  })

  it('an agent without canSpotTrade is refused with "cannot trade spot", though it reads spot fine', async () => {
    serve({
      'GET /api/v3/account': fixture('spot-account'),
      'GET /fapi/v3/agent': agentsWith(false),
    })
    const res = await verifyAster(USER, KEY, undefined, 'spot')
    assert.equal(res.status, false)
    assert.equal(res.reason, ASTER_SPOT_NOT_ALLOWED_REASON)
  })

  it('an agent missing from the list is refused', async () => {
    serve({
      'GET /api/v3/account': fixture('spot-account'),
      'GET /fapi/v3/agent': fixture('spot-agents'),
    })
    const res = await verifyAster(USER, KEY, undefined, 'spot')
    assert.equal(res.status, false)
    assert.equal(res.reason, ASTER_AGENT_NOT_LISTED_REASON)
  })

  it('a wallet that never deposited → deposit first', async () => {
    serve({ 'GET /api/v3/account': fixture('spot-refusal-deposit-first') })
    const res = await verifyAster(USER, KEY, undefined, 'spot')
    assert.equal(res.status, false)
    assert.equal(res.reason, ASTER_DEPOSIT_FIRST_REASON)
  })
})
