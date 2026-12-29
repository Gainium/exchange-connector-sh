process.env.NODE_ENV = 'testing'

/**
 * Spec 078 — a leverage change for one side in long/short mode sets isolated
 * leverage for that side only. No network: the REST client is stubbed.
 * Run: `npm test`.
 */
import { describe, it } from 'mocha'
import { deepStrictEqual, strictEqual } from 'assert'
import { Futures, PositionSide, StatusEnum } from '../../types'
import OKXExchange from './index'

function stub(posMode = 'long_short_mode') {
  const ex = new OKXExchange(Futures.usdm, 'k', 's', 'p') as any
  const sent: any[] = []
  ex.checkLimits = async () => undefined
  ex.ensureXperpMap = async () => undefined
  ex.accountConfig = async () => [{ posMode }]
  ex.client = {
    setLeverage: async (r: any) => {
      sent.push([r.mgnMode, r.posSide, r.lever])
      return [{}]
    },
  }
  return { ex, sent }
}

const ALL = [
  ['isolated', 'long', '11'],
  ['isolated', 'short', '11'],
  ['cross', undefined, '11'],
  ['cross', undefined, '11'],
]

describe('okx — leverage of one side (spec 078)', () => {
  for (const [side, posSide] of [
    [PositionSide.LONG, 'long'],
    [PositionSide.SHORT, 'short'],
  ]) {
    it(`§4.8 ${side} sets isolated ${posSide} only`, async () => {
      const { ex, sent } = stub()
      const r = await ex.futures_changeLeverage('BTC-USDT-SWAP', 11, side)
      strictEqual(r.status, StatusEnum.ok)
      strictEqual(r.data, 11)
      deepStrictEqual(sent, [['isolated', posSide, '11']])
    })
  }

  it('§4.8 one-way ignores the side', async () => {
    const { ex, sent } = stub('net_mode')
    await ex.futures_changeLeverage('BTC-USDT-SWAP', 11, PositionSide.SHORT)
    deepStrictEqual(sent, [
      ['isolated', undefined, '11'],
      ['cross', undefined, '11'],
    ])
  })

  it('§4.1 no side, or BOTH, sets everything', async () => {
    for (const side of [undefined, PositionSide.BOTH]) {
      const { ex, sent } = stub()
      await ex.futures_changeLeverage('BTC-USDT-SWAP', 11, side)
      deepStrictEqual(sent, ALL)
    }
  })

  it('§4.9 a retry keeps the side', async () => {
    const { ex, sent } = stub()
    const ok = ex.client.setLeverage
    let n = 0
    ex.client.setLeverage = async (r: any) => {
      if (n++) return ok(r)
      throw { code: '50013', msg: 'System busy' }
    }
    await ex.futures_changeLeverage('BTC-USDT-SWAP', 11, PositionSide.SHORT)
    strictEqual(n, 2)
    deepStrictEqual(sent, [['isolated', 'short', '11']])
  })
})
