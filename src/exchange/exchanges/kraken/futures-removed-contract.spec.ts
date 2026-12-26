process.env.NODE_ENV = 'testing'

/**
 * Spec `077` §4.1–§4.3: a futures contract Kraken removed from its list can
 * still be read by our name. Synthetic values, no network.
 *
 * Run: `npm test` (mocha).
 */
import assert from 'node:assert/strict'
import { before, describe, it } from 'mocha'
import { Futures, StatusEnum } from '../../types'
import KrakenExchange from './index'

const LIVE = [
  { symbol: 'PF_XBTUSD', base: 'BTC', quote: 'USD' },
  { symbol: 'PF_ETHUSD', base: 'ETH', quote: 'USD' },
]

function makeFutures(o: {
  positions?: any[]
  fills?: any[]
  refused?: boolean
}) {
  const ex: any = new KrakenExchange(Futures.usdm, '', '')
  ex.checkLimits = async () => undefined
  ex.retry = 0
  ex.futures_readLeveragePrefs = async (timeProfile: any) => ({
    prefs: new Map(),
    timeProfile,
  })
  const result = o.refused ? 'error' : 'success'
  ex.derivativesClient = {
    getOpenPositions: async () => ({ result, openPositions: o.positions }),
    getFills: async () => ({ result, fills: o.fills }),
  }
  return ex
}
const position = (symbol: string) => ({
  symbol,
  side: 'long',
  size: 10,
  price: 2,
  unrealizedFunding: 0,
})
const fill = (symbol: string) => ({
  fill_id: 'f1',
  order_id: 'o1',
  symbol,
  side: 'sell',
  price: 2.5,
  size: 10,
  fillTime: '2027-01-01T00:00:00.000Z',
  fillType: 'taker',
})

describe('spec 077 kraken futures: a contract no longer listed', () => {
  before(() => {
    const mapper = (makeFutures({}) as any).symbolMapper
    mapper.updateMaps(
      LIVE.map((l) => ({
        pair: `${l.base}-${l.quote}`,
        code: l.symbol,
        baseAsset: { name: l.base },
        quoteAsset: { name: l.quote },
      })),
    )
  })

  it('§4.1 is spelled the way Kraken spells its perpetuals', async () => {
    const ex = makeFutures({})
    assert.equal(await ex.toKrakenSymbol('EOS-USD'), 'PF_EOSUSD')
    assert.equal(await ex.toKrakenSymbol('AAPLx-USD'), 'PF_AAPLXUSD')
    assert.equal(await ex.toKrakenSymbol('BTC-EUR'), 'PF_XBTEUR')
    assert.equal(await ex.toKrakenSymbol('BTC-USD'), 'PF_XBTUSD')
  })

  it('§4.1 §4.2 a position still held on it is reported under our name', async () => {
    const ex = makeFutures({
      positions: [position('PF_EOSUSD'), position('PF_ETHUSD')],
    })
    const res = await ex.futures_getPositions('EOS-USD')
    assert.equal(res.status, StatusEnum.ok)
    assert.deepEqual(
      res.data.map((p: any) => [p.symbol, +p.positionAmt]),
      [['EOS-USD', 10]],
    )
  })

  it('§4.3 every successful answer says removed contracts are included', async () => {
    const held = await makeFutures({
      positions: [position('PF_ETHUSD')],
    }).futures_getPositions('ETH-USD')
    assert.equal(held.data[0].symbol, 'ETH-USD')
    assert.equal(held.removedContracts, true)
    const none = await makeFutures({ positions: [] }).futures_getPositions(
      'EOS-USD',
    )
    assert.deepEqual([none.data, none.removedContracts], [[], true])
    const refused = await makeFutures({
      refused: true,
    }).futures_getPositions('EOS-USD')
    assert.equal(refused.status, StatusEnum.notok)
    assert.equal(refused.removedContracts, undefined)
  })

  it('§4.2 its fills carry our name too, other rows keep theirs', async () => {
    const res = await makeFutures({
      fills: [fill('PF_EOSUSD'), fill('PF_ETHUSD')],
    }).getAccountFills(undefined, 'EOS-USD')
    assert.deepEqual(
      res.data.map((f: any) => f.symbol),
      ['EOS-USD', 'ETH-USD'],
    )
  })
})
