process.env.NODE_ENV = 'testing'

/**
 * spec 062 — Kraken spot tokenized ("xStocks") asset names were missing from
 * the asset-name map, so every fees / exchange-info pass warned
 * "Asset <X> not found in map, using fallback" once per tokenized pair base
 * (356 lines per pass). The fallback returned the key unchanged, which for
 * tokenized assets is already the altname, so names were right — only the
 * log was flooded.
 *
 * Fixtures are the real Assets / AssetPairs shapes (public Kraken API,
 * 2026-11-30). No network / auth — the Kraken client is stubbed.
 *
 * Run: `npm test` (mocha).
 */
import { describe, it, before, after } from 'mocha'
import { Logger } from '@nestjs/common'
import { Futures } from '../../types'
import KrakenExchange from './index'

const CRYPTO_ASSETS = {
  XXBT: { altname: 'XBT' },
  ZUSD: { altname: 'USD' },
}
const TOKENIZED_ASSETS = {
  AAPLx: { altname: 'AAPLx' },
  AAPLSPV: { altname: 'AAPLSPV' },
}

const pair = (altname: string, base: string, quote: string) => ({
  altname,
  wsname: `${base}/USD`,
  base,
  quote,
  tick_size: '0.01',
  lot_decimals: 8,
  pair_decimals: 2,
  ordermin: '0.01',
  costmin: '0.5',
  fees: [],
  fees_maker: [],
})

const CRYPTO_PAIRS = { XXBTZUSD: pair('XBTUSD', 'XXBT', 'ZUSD') }
const TOKENIZED_PAIRS = {
  AAPLxUSD: pair('AAPLxUSD', 'AAPLx', 'ZUSD'),
  AAPLSPVUSD: pair('AAPLSPVUSD', 'AAPLSPV', 'ZUSD'),
}

function makeExchange() {
  const ex: any = new KrakenExchange(Futures.null, '', '')
  ex.checkLimits = async () => undefined
  ex.retry = 0
  ex.getAccountPairFees = async () => new Map()
  ex.spotClient = {
    getAssetInfo: async (p?: { aclass?: string }) => ({
      error: [],
      result: p?.aclass === 'tokenized_asset' ? TOKENIZED_ASSETS : CRYPTO_ASSETS,
    }),
    getAssetPairs: async (p?: { aclass?: string }) => ({
      error: [],
      result: p?.aclass === 'tokenized_asset' ? TOKENIZED_PAIRS : CRYPTO_PAIRS,
    }),
  }
  return ex
}

describe('spec 062 — kraken spot tokenized asset names are mapped', () => {
  const warns: string[] = []
  const origWarn = Logger.warn
  const ex = makeExchange()
  before(() => {
    ;(Logger as any).warn = (m: string) => {
      warns.push(String(m))
    }
  })
  after(() => {
    ;(Logger as any).warn = origWarn
  })

  it('§1.1 exchange info + fees emit no "not found in map" warning', async () => {
    const info = await ex.getAllExchangeInfo()
    if (info.status !== 'OK') throw new Error(`info: ${info.reason}`)
    const fees = await ex.getAllUserFees()
    if (fees.status !== 'OK') throw new Error(`fees: ${fees.reason}`)
    const hits = warns.filter((w) => w.includes('not found in map'))
    if (hits.length) throw new Error(`warned: ${hits.join(' | ')}`)
  })

  it('§1.2 resolved names are unchanged (key == altname)', async () => {
    const info = await ex.getAllExchangeInfo()
    const pairs = info.data.map((i: any) => i.pair).sort()
    // The `…SPV` twin is dropped from the pair list since spec 063; its asset
    // name is still mapped (checked below).
    const want = ['AAPLx-USD', 'BTC-USD']
    if (JSON.stringify(pairs) !== JSON.stringify(want))
      throw new Error(`pairs ${pairs}`)
    const fees = await ex.getAllUserFees()
    const fp = fees.data.map((f: any) => f.pair).sort()
    if (JSON.stringify(fp) !== JSON.stringify(want)) throw new Error(`fees ${fp}`)
    for (const a of ['AAPLx', 'AAPLSPV'])
      if (ex.symbolMapper.getActualAssetName(a) !== a)
        throw new Error(`asset ${a}`)
  })

  it('§1.3 an unmapped asset warns once and returns the key', () => {
    warns.length = 0
    const m = ex.symbolMapper
    for (let i = 0; i < 5; i++) {
      if (m.getActualAssetName('ZZNOPE') !== 'ZZNOPE') throw new Error('key')
    }
    const hits = warns.filter((w) => w.includes('ZZNOPE'))
    if (hits.length !== 1) throw new Error(`warned ${hits.length} times`)
  })
})
