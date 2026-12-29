process.env.NODE_ENV = 'testing'

/**
 * Spec 078 — a leverage change for one side of an isolated hedge account keeps
 * the other side's leverage. No network: the REST client is stubbed.
 * Run: `npm test`.
 */
import { describe, it } from 'mocha'
import { deepStrictEqual, strictEqual } from 'assert'
import { Futures, MarginType, PositionSide, StatusEnum } from '../../types'
import BybitExchange from './index'

const row = (positionIdx: number, leverage: string, more = {}) => ({
  symbol: 'BTCUSDT',
  positionIdx,
  leverage,
  side: '',
  size: '0',
  tradeMode: 0,
  positionStatus: 'Normal',
  updatedTime: '1',
  ...more,
})
const HEDGE = [row(1, '8'), row(2, '5')]

function stub({
  rows = HEDGE as any[],
  marginMode = 'ISOLATED_MARGIN',
  type = 5,
  futures = Futures.usdm,
} = {}) {
  const ex = new BybitExchange(futures, 'k', 's') as any
  const sent: any[] = []
  const switched: any[] = []
  ex.checkLimits = async () => undefined
  ex.client = {
    getAccountInfo: async () => ({
      retCode: 0,
      retMsg: 'OK',
      result: { marginMode, unifiedMarginStatus: type },
    }),
    getPositionInfo: async () => ({
      retCode: 0,
      retMsg: 'OK',
      result: { list: rows },
    }),
    setLeverage: async (r: any) => {
      sent.push([r.buyLeverage, r.sellLeverage])
      return { retCode: 0, retMsg: 'OK', result: {} }
    },
    switchIsolatedMargin: async (r: any) => {
      switched.push(r)
      return { retCode: 0, retMsg: 'OK', result: {} }
    },
  }
  return { ex, sent, switched }
}

describe('bybit — leverage of one side (spec 078)', () => {
  it('§4.2 a short change keeps the long side', async () => {
    const { ex, sent } = stub()
    const r = await ex.futures_changeLeverage('BTCUSDT', 11, PositionSide.SHORT)
    strictEqual(r.status, StatusEnum.ok)
    strictEqual(r.data, 11)
    deepStrictEqual(sent, [['8', '11']])
  })

  it('§4.2 a long change keeps the short side', async () => {
    const { ex, sent } = stub()
    await ex.futures_changeLeverage('BTCUSDT', 11, PositionSide.LONG)
    deepStrictEqual(sent, [['11', '5']])
  })

  it('§4.2 a per-symbol margin account is isolated by its rows', async () => {
    const { ex, sent } = stub({
      type: 1,
      marginMode: 'REGULAR_MARGIN',
      rows: [row(1, '8', { tradeMode: 1 }), row(2, '5', { tradeMode: 1 })],
    })
    await ex.futures_changeLeverage('BTCUSDT', 11, PositionSide.SHORT)
    deepStrictEqual(sent, [['8', '11']])
  })

  it('§4.3 hedge with cross margin gets equal values', async () => {
    const { ex, sent } = stub({ marginMode: 'REGULAR_MARGIN' })
    await ex.futures_changeLeverage('BTCUSDT', 11, PositionSide.SHORT)
    deepStrictEqual(sent, [['11', '11']])
  })

  it('§4.3 a per-symbol margin account on cross gets equal values', async () => {
    const { ex, sent } = stub({ type: 1 })
    await ex.futures_changeLeverage('BTCUSDT', 11, PositionSide.SHORT)
    deepStrictEqual(sent, [['11', '11']])
  })

  it('§4.3 one-way gets equal values', async () => {
    const { ex, sent } = stub({ rows: [row(0, '8')] })
    await ex.futures_changeLeverage('BTCUSDT', 11, PositionSide.SHORT)
    deepStrictEqual(sent, [['11', '11']])
  })

  it('§4.3 a stale cached margin mode is not trusted', async () => {
    const { ex, sent } = stub()
    ex.marginMode = 'REGULAR_MARGIN'
    ex.accountType = 5
    await ex.futures_changeLeverage('BTCUSDT', 11, PositionSide.SHORT)
    deepStrictEqual(sent, [['8', '11']])
  })

  it('§4.1 no side, or BOTH, writes both and reads nothing', async () => {
    for (const side of [undefined, PositionSide.BOTH]) {
      const { ex, sent } = stub()
      ex.client.getPositionInfo = async () => {
        throw new Error('must not be read')
      }
      await ex.futures_changeLeverage('BTCUSDT', 11, side)
      deepStrictEqual(sent, [['11', '11']])
    }
  })

  for (const [name, rows] of [
    ['empty', [row(1, ''), row(2, '5')]],
    ['0', [row(1, '0'), row(2, '5')]],
    ['absent', [row(2, '5')]],
    ['without any row', []],
  ] as [string, any[]][]) {
    it(`§4.4 the other side ${name}: an error, nothing written`, async () => {
      const { ex, sent } = stub({ rows })
      const r = await ex.futures_changeLeverage(
        'BTCUSDT',
        11,
        PositionSide.SHORT,
      )
      strictEqual(r.status, StatusEnum.notok)
      deepStrictEqual(sent, [])
    })
  }

  it('§4.4 a refused position read: an error, nothing written', async () => {
    const { ex, sent } = stub()
    ex.client.getPositionInfo = async () => ({
      retCode: 10003,
      retMsg: 'API key is invalid.',
      result: {},
    })
    const r = await ex.futures_changeLeverage('BTCUSDT', 11, PositionSide.SHORT)
    strictEqual(r.status, StatusEnum.notok)
    deepStrictEqual(sent, [])
  })

  for (const how of ['answered', 'thrown']) {
    it(`§4.9 a retry after an ${how} error keeps the side`, async () => {
      const { ex, sent } = stub()
      const ok = ex.client.setLeverage
      let n = 0
      ex.client.setLeverage = async (r: any) => {
        if (n++) return ok(r)
        // `Too many visits` is retried after a second.
        const e = { retCode: 10006, retMsg: 'Too many visits' }
        if (how === 'answered') return e
        throw Object.assign(new Error(e.retMsg), { code: 10006 })
      }
      const r = await ex.futures_changeLeverage(
        'BTCUSDT',
        11,
        PositionSide.SHORT,
      )
      strictEqual(r.status, StatusEnum.ok)
      strictEqual(n, 2)
      deepStrictEqual(sent, [['8', '11']])
    })
  }

  it('§4.5 empty rows are reported on their own side', async () => {
    const { ex } = stub()
    const r = await ex.futures_getPositions('BTCUSDT')
    deepStrictEqual(
      r.data.map((p: any) => [p.positionSide, p.leverage]),
      [
        ['LONG', '8'],
        ['SHORT', '5'],
      ],
    )
  })

  it('§4.5 one-way rows are read from `side` as before', async () => {
    const { ex } = stub({ rows: [row(0, '8', { side: 'Buy', size: '1' })] })
    const r = await ex.futures_getPositions('BTCUSDT')
    strictEqual(r.data[0].positionSide, 'LONG')
  })

  const isolate = (ex: any) =>
    ex.futures_changeMarginType('BTCUSDT', MarginType.ISOLATED, 11)
  const old = (tradeMode: number) => [
    row(1, '8', { tradeMode }),
    row(2, '5', { tradeMode }),
  ]

  it('§4.6 an isolated hedge symbol is not switched again', async () => {
    const { ex, switched } = stub({ type: 1, rows: old(1) })
    const r = await isolate(ex)
    strictEqual(r.status, StatusEnum.ok)
    strictEqual(r.data, MarginType.ISOLATED)
    deepStrictEqual(switched, [])
  })

  it('§4.6 a cross, one-way or unreadable symbol is switched as before', async () => {
    const cross = stub({ type: 1, rows: old(0) })
    const oneWay = stub({ type: 1, rows: [row(0, '8', { tradeMode: 1 })] })
    const unread = stub({ type: 1, rows: [] })
    for (const { ex, switched } of [cross, oneWay, unread]) {
      strictEqual((await isolate(ex)).status, StatusEnum.ok)
      strictEqual(switched.length, 1)
      strictEqual(switched[0].tradeMode, 1)
    }
  })
})
