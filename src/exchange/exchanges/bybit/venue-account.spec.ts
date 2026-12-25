/**
 * Spec 073 — read-only Bybit account read. The venue client is a stub; the real
 * `getVenueAccount`, `readAllPages` and `handleBybitErrors` run over it.
 */
import { strict as assert } from 'assert'
import BybitExchange from './index'
import KrakenExchange from '../kraken'
import { Futures, StatusEnum } from '../../types'

const ok = (result: unknown) => ({ retCode: 0, retMsg: 'OK', result })

const position = (symbol: string, over: Record<string, unknown> = {}) => ({
  symbol,
  side: 'Buy',
  size: '3',
  avgPrice: '100',
  positionValue: '300',
  positionIdx: 0,
  positionStatus: 'Normal',
  leverage: '10',
  markPrice: '90',
  liqPrice: '',
  unrealisedPnl: '-30',
  createdTime: '1',
  updatedTime: '2',
  extra: 'x',
  ...over,
})

function stub(over: Record<string, (...a: any[]) => unknown> = {}) {
  const ex = new BybitExchange(Futures.null, 'KEY-AAA', 'SECRET-BBB') as any
  const calls: { name: string; args: any[] }[] = []
  const answers: Record<string, (...a: any[]) => unknown> = {
    getAccountInfo: () =>
      ok({ marginMode: 'REGULAR_MARGIN', unifiedMarginStatus: 5 }),
    getWalletBalance: () =>
      ok({
        list: [
          {
            accountType: 'UNIFIED',
            totalAvailableBalance: '7.5',
            coin: [
              {
                coin: 'USDT',
                walletBalance: '554.1',
                equity: '-12.25',
                unrealisedPnl: '-566.35',
                spotBorrow: '0',
                locked: '',
                extra: 'x',
              },
            ],
          },
        ],
      }),
    getSpotBorrowCheck: () =>
      ok({
        symbol: 'CAKEUSDT',
        side: 'Buy',
        spotMaxTradeAmount: '3.2',
        maxTradeAmount: '3.3',
        maxTradeQty: '1',
        borrowCoin: 'USDT',
      }),
    getPositionInfo: (p: any) =>
      p.settleCoin === 'USDC'
        ? ok({ list: [] })
        : p.cursor
          ? ok({ list: [position('BBBUSDT', { positionStatus: 'Liq' })] })
          : ok({
              list: [
                position('AAAUSDT'),
                position('EMPTYUSDT', { size: '0', side: '' }),
              ],
              nextPageCursor: 'p2',
            }),
    ...over,
  }
  // Any call outside the four reads throws: §4.
  ex.client = new Proxy(
    {},
    {
      get:
        (_t, name: string) =>
        async (...args: any[]) => {
          calls.push({ name, args })
          if (!answers[name]) throw new Error(`unexpected call ${name}`)
          return answers[name](...args)
        },
    },
  )
  return { ex, calls }
}

describe('bybit venue account read (spec 073)', () => {
  it('§1 returns the venue figures as given, named fields only', async () => {
    const { ex, calls } = stub()
    const res = await ex.getVenueAccount('CAKEUSDT', 'Buy')
    assert.equal(res.status, StatusEnum.ok)
    const { time, positions, ...rest } = res.data
    assert.ok(time > 0)
    assert.deepEqual(rest, {
      marginMode: 'REGULAR_MARGIN',
      unifiedMarginStatus: 5,
      totalAvailableBalance: '7.5',
      usdt: {
        walletBalance: '554.1',
        equity: '-12.25',
        unrealisedPnl: '-566.35',
        spotBorrow: '0',
        locked: null,
      },
      spotLimit: {
        symbol: 'CAKEUSDT',
        side: 'Buy',
        spotMaxTradeAmount: '3.2',
        maxTradeAmount: '3.3',
      },
    })
    assert.deepEqual(
      positions.map((p: any) => [p.symbol, p.positionStatus, p.settleCoin]),
      [
        ['AAAUSDT', 'Normal', 'USDT'],
        ['BBBUSDT', 'Liq', 'USDT'],
      ],
    )
    assert.equal(positions[0].liqPrice, null)
    assert.equal('extra' in positions[0], false)
    assert.deepEqual(calls.find((c) => c.name === 'getWalletBalance')?.args, [
      { accountType: 'UNIFIED', coin: 'USDT' },
    ])
    assert.deepEqual(calls.find((c) => c.name === 'getSpotBorrowCheck')?.args, [
      'CAKEUSDT',
      'Buy',
    ])
    assert.deepEqual(
      calls
        .filter((c) => c.name === 'getPositionInfo')
        .map((c) => [c.args[0].category, c.args[0].settleCoin]),
      [
        ['linear', 'USDT'],
        ['linear', 'USDT'],
        ['linear', 'USDC'],
      ],
    )
  })

  it('§1 no USDT row reads null, not zero', async () => {
    const { ex } = stub({
      getWalletBalance: () =>
        ok({
          list: [
            { accountType: 'UNIFIED', totalAvailableBalance: '', coin: [] },
          ],
        }),
    })
    const res = await ex.getVenueAccount('CAKEUSDT', 'Buy')
    assert.equal(res.status, StatusEnum.ok)
    assert.equal(res.data.usdt, null)
    assert.equal(res.data.totalAvailableBalance, null)
  })

  for (const name of [
    'getAccountInfo',
    'getWalletBalance',
    'getSpotBorrowCheck',
    'getPositionInfo',
  ]) {
    it(`§2 ${name} refused fails the whole read`, async () => {
      const { ex } = stub({
        [name]: () => ({ retCode: 10005, retMsg: 'Permission denied' }),
      })
      const res = await ex.getVenueAccount('CAKEUSDT', 'Buy')
      assert.equal(res.status, StatusEnum.notok)
      assert.equal(res.data, null)
      assert.match(res.reason, new RegExp(`${name}.*Permission denied`))
    })

    it(`§2 ${name} throwing answers NOTOK without the credentials`, async () => {
      const { ex } = stub({
        [name]: () => {
          throw {
            code: 401,
            message: 'API key is invalid.',
            requestOptions: { key: 'KEY-AAA', secret: 'SECRET-BBB' },
          }
        },
      })
      const res = await ex.getVenueAccount('CAKEUSDT', 'Buy')
      assert.equal(res.status, StatusEnum.notok)
      assert.match(res.reason, new RegExp(`${name}.*API key is invalid`))
      assert.doesNotMatch(JSON.stringify(res), /KEY-AAA|SECRET-BBB/)
    })
  }

  it('§2 an account the venue did not return is NOTOK', async () => {
    const { ex } = stub({ getWalletBalance: () => ok({ list: [] }) })
    const res = await ex.getVenueAccount('CAKEUSDT', 'Buy')
    assert.equal(res.status, StatusEnum.notok)
  })

  it('§2 a retryable error replays the read for the same symbol and side', async () => {
    let n = 0
    const { ex, calls } = stub({
      getSpotBorrowCheck: () =>
        n++ === 0
          ? { retCode: 10016, retMsg: 'Internal System Error' }
          : ok({ symbol: 'CAKEUSDT', side: 'Sell', spotMaxTradeAmount: '1' }),
    })
    const res = await ex.getVenueAccount('CAKEUSDT', 'Sell')
    assert.equal(res.status, StatusEnum.ok)
    const asked = calls.filter((c) => c.name === 'getSpotBorrowCheck')
    assert.deepEqual(
      asked.map((c) => c.args),
      [
        ['CAKEUSDT', 'Sell'],
        ['CAKEUSDT', 'Sell'],
      ],
    )
  })

  it('§3 symbol and side are normalised', async () => {
    const { ex, calls } = stub()
    await ex.getVenueAccount('cakeusdt', 'BUY')
    assert.deepEqual(calls.find((c) => c.name === 'getSpotBorrowCheck')?.args, [
      'CAKEUSDT',
      'Buy',
    ])
  })

  for (const [symbol, side] of [
    ['', 'Buy'],
    ['CAKE-USDT', 'Buy'],
    ['CAKEUSDT', 'hold'],
    [undefined, undefined],
  ]) {
    it(`§3 refuses ${symbol}/${side} with no venue call`, async () => {
      const { ex, calls } = stub()
      const res = await ex.getVenueAccount(symbol, side)
      assert.equal(res.status, StatusEnum.notok)
      assert.equal(calls.length, 0)
    })
  }

  it('§4 only the four read calls are sent', async () => {
    const { ex, calls } = stub()
    await ex.getVenueAccount('CAKEUSDT', 'Buy')
    assert.deepEqual([...new Set(calls.map((c) => c.name))].sort(), [
      'getAccountInfo',
      'getPositionInfo',
      'getSpotBorrowCheck',
      'getWalletBalance',
    ])
  })

  it('§5 another exchange answers NOTOK', async () => {
    const ex = new KrakenExchange(Futures.null, 'k', 's') as any
    const res = await ex.getVenueAccount('CAKEUSDT', 'Buy')
    assert.equal(res.status, StatusEnum.notok)
    assert.match(res.reason, /not available/)
  })
})
