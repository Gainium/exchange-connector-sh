process.env.NODE_ENV = 'testing'

/**
 * Spec 078 — a leverage change for one side of a classic isolated hedge account
 * keeps the other side's leverage. No network: the REST clients are stubbed.
 * Run: `npm test`.
 */
import { describe, it } from 'mocha'
import { deepStrictEqual, strictEqual } from 'assert'
import { Futures, PositionSide, StatusEnum } from '../../types'
import BitgetExchange from './index'

function stub(account: Record<string, unknown> = {}) {
  // A distinct key per stub so the process-wide account-mode cache is clean.
  const ex = new BitgetExchange(
    Futures.usdm,
    `k-${Math.random()}`,
    's',
    'p',
  ) as any
  const sent: any[] = []
  ex.checkLimits = async () => undefined
  // Classic account: v3 settings is refused with a Bitget business error.
  ex.orderClient = {
    getAccountSettingsV3: async () => {
      throw { code: 400, body: { code: '40084', msg: 'classic account' } }
    },
  }
  ex.client = {
    getFuturesAccountAsset: async () => ({
      code: '00000',
      data: {
        marginMode: 'isolated',
        posMode: 'hedge_mode',
        isolatedLongLever: '8',
        isolatedShortLever: 5,
        ...account,
      },
    }),
    setFuturesLeverage: async (r: any) => {
      sent.push({
        long: r.longLeverage,
        short: r.shortLeverage,
        holdSide: r.holdSide,
        leverage: r.leverage,
      })
      return { code: '00000', data: {} }
    },
  }
  return { ex, sent }
}

const pair = (long: string, short: string) => [
  { long, short, holdSide: undefined, leverage: '11' },
]
const plain = (holdSide?: string) => ({
  long: undefined,
  short: undefined,
  holdSide,
  leverage: '11',
})

describe('bitget classic — leverage of one side (spec 078)', () => {
  it('§4.7 a short change keeps the long side', async () => {
    const { ex, sent } = stub()
    const r = await ex.futures_changeLeverage('BTCUSDT', 11, PositionSide.SHORT)
    strictEqual(r.status, StatusEnum.ok)
    strictEqual(r.data, 11)
    deepStrictEqual(sent, pair('8', '11'))
  })

  it('§4.7 a long change keeps the short side', async () => {
    const { ex, sent } = stub()
    await ex.futures_changeLeverage('BTCUSDT', 11, PositionSide.LONG)
    deepStrictEqual(sent, pair('11', '5'))
  })

  it('§4.7 cross margin and one-way are as before', async () => {
    for (const account of [
      { marginMode: 'crossed' },
      { posMode: 'one_way_mode' },
    ]) {
      const { ex, sent } = stub(account)
      await ex.futures_changeLeverage('BTCUSDT', 11, PositionSide.SHORT)
      deepStrictEqual(sent, [plain()])
    }
  })

  it('§4.1 no side, or BOTH, writes both sides', async () => {
    for (const side of [undefined, PositionSide.BOTH]) {
      const { ex, sent } = stub()
      await ex.futures_changeLeverage('BTCUSDT', 11, side)
      deepStrictEqual(sent, [plain('long'), plain('short')])
    }
  })

  for (const value of [undefined, '', '0', 'x']) {
    it(`§4.7 the other side at ${JSON.stringify(value)}: an error, nothing written`, async () => {
      const { ex, sent } = stub({ isolatedLongLever: value })
      const r = await ex.futures_changeLeverage(
        'BTCUSDT',
        11,
        PositionSide.SHORT,
      )
      strictEqual(r.status, StatusEnum.notok)
      deepStrictEqual(sent, [])
    })
  }

  for (const where of ['read', 'answered', 'thrown']) {
    it(`§4.9 a retry (${where}) keeps the side`, async () => {
      const { ex, sent } = stub()
      const name =
        where === 'read' ? 'getFuturesAccountAsset' : 'setFuturesLeverage'
      const ok = ex.client[name]
      let n = 0
      ex.client[name] = async (r: any) => {
        if (n++) return ok(r)
        const e = { code: '429', msg: 'Too many requests' }
        if (where === 'answered') return e
        throw { code: 429, body: e, message: e.msg }
      }
      const r = await ex.futures_changeLeverage(
        'BTCUSDT',
        11,
        PositionSide.SHORT,
      )
      strictEqual(n, 2, 'was not retried')
      strictEqual(r.status, StatusEnum.ok)
      deepStrictEqual(sent, pair('8', '11'))
    })
  }
})
