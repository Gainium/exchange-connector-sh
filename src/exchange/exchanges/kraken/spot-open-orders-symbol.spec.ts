process.env.NODE_ENV = 'testing'

/**
 * spec 061 — Kraken spot getAllOpenOrders(symbol) filtered OpenOrders rows by
 * `descr.pair === toKrakenSymbol(symbol)`. toKrakenSymbol returns the AssetPairs
 * KEY (`XZECZEUR`, `XXBTZUSD`) while OpenOrders rows carry the ALTNAME
 * (`ZECEUR`, `XBTUSD`), so on every pair whose key and altname differ the
 * per-symbol count was 0 and the per-symbol list was empty. Pairs whose key
 * equals the altname (`SOLEUR`) were unaffected.
 *
 * Fixtures are the real AssetPairs / Assets shapes (public Kraken API,
 * 2026-11-29). No network / auth — the Kraken client is stubbed.
 *
 * Run: `npm test` (mocha).
 */
import { describe, it, before } from 'mocha'
import { Futures } from '../../types'
import KrakenExchange from './index'

const ASSETS = {
  XZEC: { altname: 'ZEC' },
  XXBT: { altname: 'XBT' },
  SOL: { altname: 'SOL' },
  ZEUR: { altname: 'EUR' },
  ZUSD: { altname: 'USD' },
}

const pair = (
  altname: string,
  wsname: string,
  base: string,
  quote: string,
) => ({
  altname,
  wsname,
  base,
  quote,
  tick_size: '0.01',
  lot_decimals: 8,
  pair_decimals: 2,
  ordermin: '0.01',
  costmin: '0.5',
})

const ASSET_PAIRS = {
  XZECZEUR: pair('ZECEUR', 'ZEC/EUR', 'XZEC', 'ZEUR'),
  XXBTZUSD: pair('XBTUSD', 'XBT/USD', 'XXBT', 'ZUSD'),
  SOLEUR: pair('SOLEUR', 'SOL/EUR', 'SOL', 'ZEUR'),
}

const openRow = (descrPair: string, userref: number) => ({
  status: 'open',
  userref,
  vol: '1',
  vol_exec: '0',
  opentm: 1795900000.1,
  descr: { pair: descrPair, price: '10', ordertype: 'limit', type: 'buy' },
})

const OPEN = {
  'OZEC01-AAAAA-AAAAAA': openRow('ZECEUR', 1),
  'OSOL01-AAAAA-AAAAAA': openRow('SOLEUR', 2),
  'OSOL02-AAAAA-AAAAAA': openRow('SOLEUR', 3),
  'OXBT01-AAAAA-AAAAAA': openRow('XBTUSD', 4),
  'OXBT02-AAAAA-AAAAAA': openRow('XBTUSD', 5),
  'OXBT03-AAAAA-AAAAAA': openRow('XBTUSD', 6),
}

function makeExchange() {
  const ex: any = new KrakenExchange(Futures.null, '', '')
  ex.checkLimits = async () => undefined
  ex.retry = 0
  ex.spotClient = {
    getAssetInfo: async () => ({ error: [], result: ASSETS }),
    getAssetPairs: async (params?: { aclass?: string }) =>
      params?.aclass
        ? { error: [], result: {} }
        : { error: [], result: ASSET_PAIRS },
    getOpenOrders: async () => ({ error: [], result: { open: OPEN } }),
  }
  return ex
}

describe('spec 061 — kraken spot open orders are filtered by our symbol', () => {
  const ex = makeExchange()
  before(async () => {
    const info = await ex.getAllExchangeInfo()
    if (info.status !== 'OK') throw new Error(`exchange info: ${info.reason}`)
  })

  const COUNTS: Array<[string, number]> = [
    ['ZEC-EUR', 1],
    ['BTC-USD', 3],
    ['SOL-EUR', 2],
  ]

  describe('§1.1 count for one symbol', () => {
    for (const [symbol, want] of COUNTS) {
      it(`${symbol} -> ${want}`, async () => {
        const r = await ex.getAllOpenOrders(symbol)
        if (r.status !== 'OK') throw new Error(`notok ${r.reason}`)
        if (r.data !== want) throw new Error(`got ${r.data} want ${want}`)
      })
    }
  })

  describe('§1.2 list for one symbol holds only that symbol', () => {
    for (const [symbol, want] of COUNTS) {
      it(`${symbol} -> ${want} order(s), all ${symbol}`, async () => {
        const r = await ex.getAllOpenOrders(symbol, true)
        if (r.status !== 'OK') throw new Error(`notok ${r.reason}`)
        if (r.data.length !== want)
          throw new Error(`got ${r.data.length} want ${want}`)
        for (const o of r.data)
          if (o.symbol !== symbol) throw new Error(`row symbol ${o.symbol}`)
      })
    }
  })

  describe('§1.3 no symbol still returns every open order', () => {
    it('count 6', async () => {
      const r = await ex.getAllOpenOrders()
      if (r.data !== 6) throw new Error(`got ${r.data}`)
    })
  })

  describe('§1.4 a pair with no open orders counts 0', () => {
    it('ZEC-USD (not listed) -> 0', async () => {
      const r = await ex.getAllOpenOrders('ZEC-USD')
      if (r.data !== 0) throw new Error(`got ${r.data}`)
    })
  })
})
