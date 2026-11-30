process.env.NODE_ENV = 'testing'

/**
 * spec 063 — Kraken's tokenized AssetPairs list every xStock twice: under the
 * `…x` pair (`AAPLxUSD`) and under an `…SPV` twin (`AAPLSPVUSD`) that, since
 * late Nov 2026, has its own altname. The connector deduped by altname, so
 * both surfaced (AAPLx-USD + AAPLSPV-USD).
 *
 * Fixtures are the real AssetPairs / Ticker shapes (public Kraken API,
 * 2026-11-30). No network / auth — the Kraken client is stubbed.
 *
 * Run: `npm test` (mocha).
 */
import { describe, it } from 'mocha'
import { Futures } from '../../types'
import KrakenExchange from './index'

const pair = (altname: string, base: string, quote: string) => ({
  altname,
  wsname: `${base}/USD`,
  base,
  quote,
  tick_size: '0.01',
  lot_decimals: 8,
  pair_decimals: 2,
  ordermin: '0.00000001',
  costmin: '0.5',
  fees: [],
  fees_maker: [],
})

const CRYPTO_PAIRS = { XXBTZUSD: pair('XBTUSD', 'XXBT', 'ZUSD') }
const TOKENIZED_PAIRS = {
  AAPLxUSD: pair('AAPLxUSD', 'AAPLx', 'ZUSD'),
  AAPLSPVUSD: pair('AAPLSPVUSD', 'AAPLSPV', 'ZUSD'),
  'BRK.BxUSD': pair('BRK.BxUSD', 'BRK.Bx', 'ZUSD'),
  'BRK.BSPVUSD': pair('BRK.BSPVUSD', 'BRK.BSPV', 'ZUSD'),
  // An SPV listing with no `x` twin must survive (§1.3).
  LONESPVUSD: pair('LONESPVUSD', 'LONESPV', 'ZUSD'),
}
const ASSETS = {
  XXBT: { altname: 'XBT' },
  ZUSD: { altname: 'USD' },
}
const TOKENIZED_ASSETS = Object.fromEntries(
  ['AAPLx', 'AAPLSPV', 'BRK.Bx', 'BRK.BSPV', 'LONESPV'].map((a) => [
    a,
    { altname: a },
  ]),
)
const tick = (c: string) => ({ c: [c, '1'] })
const TICKERS = { XXBTZUSD: tick('90000') }
const TOKENIZED_TICKERS = {
  AAPLxUSD: tick('358.93'),
  AAPLSPVUSD: tick('360.30'),
  'BRK.BxUSD': tick('500'),
  'BRK.BSPVUSD': tick('501'),
  LONESPVUSD: tick('10'),
}

function makeExchange() {
  const ex: any = new KrakenExchange(Futures.null, '', '')
  ex.checkLimits = async () => undefined
  ex.retry = 0
  ex.getAccountPairFees = async () => new Map()
  const tok = (p: any) =>
    p?.aclass === 'tokenized_asset' || p?.asset_class === 'tokenized_asset'
  ex.spotClient = {
    getAssetInfo: async (p?: any) => ({
      error: [],
      result: tok(p) ? TOKENIZED_ASSETS : ASSETS,
    }),
    getAssetPairs: async (p?: any) => ({
      error: [],
      result: tok(p) ? TOKENIZED_PAIRS : CRYPTO_PAIRS,
    }),
    getTicker: async (p?: any) => ({
      error: [],
      result: tok(p) ? TOKENIZED_TICKERS : TICKERS,
    }),
  }
  return ex
}

const WANT = ['AAPLx-USD', 'BRK.Bx-USD', 'BTC-USD', 'LONESPV-USD']
const eq = (a: unknown, b: unknown, what: string) => {
  if (JSON.stringify(a) !== JSON.stringify(b))
    throw new Error(
      `${what}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`,
    )
}

describe('spec 063 — kraken spot xStocks surface once (no SPV twin)', () => {
  const ex = makeExchange()

  it('§1.1/§1.3/§1.5 exchange info drops SPV twins, keeps a lone SPV', async () => {
    const info = await ex.getAllExchangeInfo()
    if (info.status !== 'OK') throw new Error(`info: ${info.reason}`)
    eq(info.data.map((i: any) => i.pair).sort(), WANT, 'pairs')
    const aapl = info.data.find((i: any) => i.pair === 'AAPLx-USD')
    eq([aapl.code, aapl.assetClass], ['AAPLxUSD', 'stock'], 'AAPLx row')
    eq(ex.symbolMapper.isTokenized('AAPLx-USD'), true, 'AAPLx tokenized')
    eq(ex.symbolMapper.isTokenized('AAPLSPV-USD'), false, 'SPV tokenized')
    eq(ex.symbolMapper.isTokenized('BTC-USD'), false, 'BTC tokenized')
  })

  it('§1.2 fees drop SPV twins', async () => {
    const fees = await ex.getAllUserFees()
    if (fees.status !== 'OK') throw new Error(`fees: ${fees.reason}`)
    eq(fees.data.map((f: any) => f.pair).sort(), WANT, 'fee pairs')
  })

  it('§1.4 prices carry the x price, never the SPV twin', async () => {
    await ex.getAllExchangeInfo()
    const prices = await ex.getAllPrices()
    if (prices.status !== 'OK') throw new Error(`prices: ${prices.reason}`)
    const map = Object.fromEntries(
      prices.data.map((p: any) => [p.pair, p.price]),
    )
    eq(map['AAPLx-USD'], 358.93, 'AAPLx price')
    eq(map['BRK.Bx-USD'], 500, 'BRK.Bx price')
    eq(map['LONESPV-USD'], 10, 'lone SPV price')
    eq(map['BTC-USD'], 90000, 'BTC price')
    eq(
      prices.data.filter(
        (p: any) => /SPV-USD$/.test(p.pair) && p.pair !== 'LONESPV-USD',
      ).length,
      0,
      'SPV twin prices',
    )
    eq(prices.data.length, 4, 'price count')
  })
})
