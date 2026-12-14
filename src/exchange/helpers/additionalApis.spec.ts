process.env.NODE_ENV = 'testing'

/**
 * `/datafeed/candles` routes each exchange to its own client. The Hyperliquid
 * spot case used to build a Hyperliquid client and then call `kucoin`, a
 * `const` declared by another `case` of the same switch: at runtime that is a
 * temporal-dead-zone ReferenceError, so the route answered 400 for every
 * Hyperliquid spot pair. Each Hyperliquid market must reach a Hyperliquid
 * client of the matching market type.
 *
 * Run: `npm test` (mocha). No network: the clients' getCandles are stubbed.
 */
import { afterEach, beforeEach, describe, it } from 'mocha'
import { ExchangeEnum, ExchangeIntervals } from '../types'
import Hyperliquid from '../exchanges/hyperliquid'
import Kucoin from '../exchanges/kucoin'
import { getCandles } from './additionalApis'

function ok(label: string, cond: boolean, detail: () => string) {
  if (!cond) {
    throw new Error(`${label}: ${detail()}`)
  }
}

type Call = { client: string; usdm: boolean; args: unknown[] }

describe('additionalApis getCandles routing', () => {
  const hlProto = Hyperliquid.prototype as any
  const kcProto = Kucoin.prototype as any
  let hlOriginal: unknown
  let kcOriginal: unknown
  let calls: Call[]

  beforeEach(() => {
    calls = []
    hlOriginal = hlProto.getCandles
    kcOriginal = kcProto.getCandles
    hlProto.getCandles = async function (...args: unknown[]) {
      calls.push({ client: 'hyperliquid', usdm: !!this.usdm, args })
      return { status: 'OK', data: [] }
    }
    kcProto.getCandles = async function (...args: unknown[]) {
      calls.push({ client: 'kucoin', usdm: !!this.usdm, args })
      return { status: 'OK', data: [] }
    }
  })

  afterEach(() => {
    hlProto.getCandles = hlOriginal
    kcProto.getCandles = kcOriginal
  })

  const params = {
    symbol: 'HYPE/USDC',
    type: ExchangeIntervals.oneH,
    startAt: 1_700_000_000_000,
    endAt: 1_700_036_000_000,
  }

  for (const [exchange, usdm] of [
    [ExchangeEnum.hyperliquid, false],
    [ExchangeEnum.hyperliquidLinear, true],
  ] as const) {
    it(`${exchange} reaches a Hyperliquid ${usdm ? 'perp' : 'spot'} client`, async () => {
      await getCandles(exchange, params)
      ok('one call', calls.length === 1, () => JSON.stringify(calls))
      const [call] = calls
      ok('client', call.client === 'hyperliquid', () => call.client)
      ok('market', call.usdm === usdm, () => `usdm=${call.usdm}`)
      ok(
        'args',
        JSON.stringify(call.args) ===
          JSON.stringify([
            params.symbol,
            params.type,
            params.startAt,
            params.endAt,
          ]),
        () => JSON.stringify(call.args),
      )
    })
  }
})
