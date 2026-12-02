process.env.NODE_ENV = 'testing'

/**
 * Binance spot price band: the connector maps the pair's
 * `PERCENT_PRICE_BY_SIDE` filter to `priceMultiplier` so main-app holds an
 * order ahead of the price only when Binance would refuse it, instead of
 * against a flat default band.
 *
 * Run: `npm test` (mocha). No network — the REST client is stubbed with the
 * filters Binance spot returned for SUNUSDT on 2026-12-01.
 */
import { describe, it } from 'mocha'
import { ExchangeDomain, Futures, StatusEnum } from '../../types'
import BinanceExchange from './index'
import { binanceSpotPriceMultiplier } from './priceBand'

const eq = (label: string, actual: unknown, expected: unknown) => {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${expected}, got ${actual}`)
  }
}

const sunusdt = {
  symbol: 'SUNUSDT',
  status: 'TRADING',
  isSpotTradingAllowed: true,
  baseAsset: 'SUN',
  quoteAsset: 'USDT',
  filters: [
    { filterType: 'PRICE_FILTER', tickSize: '0.00001000' },
    { filterType: 'LOT_SIZE', minQty: '1', maxQty: '9000000', stepSize: '1' },
    {
      filterType: 'PERCENT_PRICE_BY_SIDE',
      bidMultiplierUp: '1.2',
      bidMultiplierDown: '0.5',
      askMultiplierUp: '2',
      askMultiplierDown: '0.8',
      avgPriceMins: 5,
    },
    { filterType: 'NOTIONAL', minNotional: '5.00000000' },
    { filterType: 'MAX_NUM_ORDERS', maxNumOrders: 200 },
  ],
}

function stub(symbols: unknown[]) {
  const ex = new BinanceExchange(ExchangeDomain.com, Futures.null, 'k', 's') as any
  ex.checkLimits = async () => undefined
  ex.client = { getExchangeInfo: async () => ({ symbols }) }
  return ex
}

describe('binance spot — PERCENT_PRICE_BY_SIDE band', () => {
  it('maps a sell ahead of the price to askMultiplierUp, a buy to bidMultiplierDown', () => {
    const m = binanceSpotPriceMultiplier(sunusdt.filters)
    eq('up', m?.up, 2)
    eq('down', m?.down, 0.5)
    eq('decimals unset', (m as any)?.decimals, undefined)
  })

  it('no filter or unusable multipliers is no band', () => {
    eq('none', binanceSpotPriceMultiplier([]), undefined)
    eq('null', binanceSpotPriceMultiplier(undefined), undefined)
    eq(
      'bad',
      binanceSpotPriceMultiplier([
        { filterType: 'PERCENT_PRICE_BY_SIDE', askMultiplierUp: '0', bidMultiplierDown: '' } as any,
      ]),
      undefined,
    )
  })

  it('spot_getExchangeInfo carries the band', async () => {
    const res = await stub([sunusdt]).getExchangeInfo('SUNUSDT')
    eq('status', res.status, StatusEnum.ok)
    eq('up', res.data?.priceMultiplier?.up, 2)
    eq('down', res.data?.priceMultiplier?.down, 0.5)
  })

  it('spot_getAllExchangeInfo carries the band', async () => {
    const res = await stub([sunusdt]).getAllExchangeInfo()
    eq('status', res.status, StatusEnum.ok)
    const p = res.data?.find((x: any) => x.pair === 'SUNUSDT')
    eq('up', p?.priceMultiplier?.up, 2)
    eq('down', p?.priceMultiplier?.down, 0.5)
  })
})
