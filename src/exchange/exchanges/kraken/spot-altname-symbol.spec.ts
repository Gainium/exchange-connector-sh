process.env.NODE_ENV = 'testing'

/**
 * spec 060 — Kraken spot order rows carry `descr.pair` as the pair's ALTNAME
 * (`ZECEUR`, `XBTUSD`), while the symbol map was keyed only by the AssetPairs
 * KEY (`XZECZEUR`, `XXBTZUSD`). The lookup missed and the fallback guessed by
 * string rule: `ZECEUR` -> `ECEUR`, `XBTUSD` -> `XBTUSD`. Pairs whose key and
 * altname are equal (`SOLEUR`) were unaffected.
 *
 * Fixtures are the real AssetPairs / Assets shapes for these pairs (public
 * Kraken API, 2026-11-29). No network / auth — the Kraken client is stubbed.
 *
 * Run: `npm test` (mocha).
 */
import { describe, it, before } from 'mocha'
import { Futures } from '../../types'
import KrakenExchange from './index'

const ASSETS = {
  XZEC: { altname: 'ZEC' },
  XXRP: { altname: 'XRP' },
  XETH: { altname: 'ETH' },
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
  XXRPZEUR: pair('XRPEUR', 'XRP/EUR', 'XXRP', 'ZEUR'),
  XETHZEUR: pair('ETHEUR', 'ETH/EUR', 'XETH', 'ZEUR'),
  XXBTZUSD: pair('XBTUSD', 'XBT/USD', 'XXBT', 'ZUSD'),
  SOLEUR: pair('SOLEUR', 'SOL/EUR', 'SOL', 'ZEUR'),
}

const CASES: Array<[string, string]> = [
  ['ZECEUR', 'ZEC-EUR'],
  ['XRPEUR', 'XRP-EUR'],
  ['ETHEUR', 'ETH-EUR'],
  ['XBTUSD', 'BTC-USD'],
  ['SOLEUR', 'SOL-EUR'],
]

const row = (descrPair: string) => ({
  status: 'closed',
  cl_ord_id: 'D-abc',
  vol: '1',
  vol_exec: '1',
  price: '10',
  fee: '0.01',
  descr: { pair: descrPair, price: '10', ordertype: 'limit', type: 'sell' },
})

function makeExchange() {
  const ex: any = new KrakenExchange(Futures.null, '', '')
  ex.checkLimits = async () => undefined
  ex.retry = 0
  let closedRow: any
  ex.spotClient = {
    getAssetInfo: async () => ({ error: [], result: ASSETS }),
    getAssetPairs: async (params?: { aclass?: string }) =>
      params?.aclass
        ? { error: [], result: {} }
        : { error: [], result: ASSET_PAIRS },
    getOpenOrders: async () => ({ error: [], result: { open: {} } }),
    getClosedOrders: async () => ({
      error: [],
      result: { closed: { 'OAAAAA-BBBBB-CCCCCC': closedRow } },
    }),
  }
  return {
    ex,
    setClosed: (r: any) => {
      closedRow = r
    },
  }
}

describe('spec 060 — kraken spot readback symbol is our pair', () => {
  const { ex, setClosed } = makeExchange()
  before(async () => {
    const info = await ex.getAllExchangeInfo()
    if (info.status !== 'OK') throw new Error(`exchange info: ${info.reason}`)
  })

  describe('§1.1 QueryOrders row (convertSpotQueryOrder)', () => {
    for (const [descrPair, want] of CASES) {
      it(`${descrPair} -> ${want}`, async () => {
        const o = await ex.convertSpotQueryOrder(
          'OAAAAA-BBBBB-CCCCCC',
          row(descrPair),
          want,
          'D-abc',
        )
        if (o.symbol !== want) throw new Error(`got ${o.symbol} want ${want}`)
      })
    }
  })

  describe('§1.2 cl_ord_id lookup (findSpotOrderByClOrdId)', () => {
    for (const [descrPair, want] of CASES) {
      it(`${descrPair} -> ${want}`, async () => {
        setClosed(row(descrPair))
        const r = await ex.findSpotOrderByClOrdId('D-abc', want)
        if (r.kind !== 'found') throw new Error(`lookup ${r.kind} ${r.reason}`)
        const got = r.order.data.symbol
        if (got !== want) throw new Error(`got ${got} want ${want}`)
      })
    }
  })

  describe('§1.3 key and slash-less wsname also resolve', () => {
    const more: Array<[string, string]> = [
      ['XZECZEUR', 'ZEC-EUR'],
      ['XXBTZUSD', 'BTC-USD'],
    ]
    for (const [k, want] of more) {
      it(`${k} -> ${want}`, async () => {
        const got = await ex.normalizeSymbol(k)
        if (got !== want) throw new Error(`got ${got} want ${want}`)
      })
    }
  })

  describe('§1.4 unknown pair is returned unchanged, not guessed', () => {
    it('ZFOOEUR stays ZFOOEUR', async () => {
      const got = await ex.normalizeSymbol('ZFOOEUR')
      if (got !== 'ZFOOEUR') throw new Error(`got ${got}`)
    })
  })

  describe('§1.5 our -> Kraken direction unchanged', () => {
    it('ZEC-EUR -> XZECZEUR', async () => {
      const got = await ex.toKrakenSymbol('ZEC-EUR')
      if (got !== 'XZECZEUR') throw new Error(`got ${got}`)
    })
  })
})
