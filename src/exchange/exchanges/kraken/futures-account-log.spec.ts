process.env.NODE_ENV = 'testing'

/**
 * Spec `066` — `/accountLog`: Kraken Futures account-log entries, read-only.
 * Driven over the REAL `getAccountLog` with the Kraken client stubbed. All
 * values are synthetic because this file is public.
 *
 * Run: `npm test` (mocha). No network / auth needed.
 */
import { describe, it } from 'mocha'
import assert from 'assert'
import { Futures, StatusEnum } from '../../types'
import KrakenExchange from './index'
import BinanceExchange from '../binance'
import { krakenAccountLogCount } from './accountLog'

function makeFutures(reply: any) {
  const ex: any = new KrakenExchange(Futures.usdm, '', '')
  ex.checkLimits = async () => undefined
  ex.retry = 0
  const calls: any[] = []
  ex.derivativesClient = {
    getAccountLog: async (params: any) => {
      calls.push(params)
      return reply
    },
  }
  return { ex, calls }
}

const TRADE = {
  id: 202,
  date: '2026-01-02T03:04:05.678Z',
  info: 'futures trade',
  asset: 'usd',
  contract: 'PF_ETHUSD',
  execution: 'exec-aaa',
  fee: 0.0123,
  realized_pnl: 1.5,
  realized_funding: null,
  trade_price: 1000.5,
  mark_price: 1000.1,
  old_balance: 10,
  new_balance: 11.4877,
  margin_account: 'flex',
  booking_uid: 'book-1',
  collateral: 'USD',
  funding_rate: null,
  new_average_entry_price: 999,
  old_average_entry_price: 998,
}
const LIQ = {
  id: 201,
  date: '2026-01-02T03:00:00.000Z',
  info: 'liquidation fee',
  asset: 'usd',
  contract: 'PF_XRPUSD',
  execution: 'exec-bbb',
  fee: null,
  realized_pnl: null,
  liquidation_fee: 0.25,
  old_balance: 10.25,
  new_balance: 10,
  margin_account: 'flex',
  booking_uid: 'book-2',
}

describe('Kraken futures account log (spec 066)', () => {
  it('§1.1 §1.4 §1.7 maps every field, keeps venue numbers, invents no quantity', async () => {
    const { ex, calls } = makeFutures({
      result: 'success',
      serverTime: 'x',
      accountUid: 'acct-secret',
      logs: [TRADE, LIQ],
    })
    const res = await ex.getAccountLog()
    assert.strictEqual(res.status, StatusEnum.ok)
    assert.strictEqual(calls.length, 1)
    assert.deepStrictEqual(res.data[0], {
      id: 202,
      date: TRADE.date,
      timestamp: Date.parse(TRADE.date),
      info: 'futures trade',
      asset: 'usd',
      contract: 'PF_ETHUSD',
      execution: 'exec-aaa',
      fee: 0.0123,
      realizedPnl: 1.5,
      realizedFunding: null,
      tradePrice: 1000.5,
      markPrice: 1000.1,
      liquidationFee: null,
      oldBalance: 10,
      newBalance: 11.4877,
      marginAccount: 'flex',
      bookingUid: 'book-1',
    })
    assert.strictEqual(res.data[1].info, 'liquidation fee')
    assert.strictEqual(res.data[1].liquidationFee, 0.25)
    assert.strictEqual(res.data[1].fee, null)
    assert.strictEqual(res.data[1].tradePrice, null)
    assert.ok(!('quantity' in res.data[0]))
    assert.ok(!JSON.stringify(res.data).includes('acct-secret'))
  })

  it('§1.2 pages by before and clamps count', async () => {
    const { ex, calls } = makeFutures({ result: 'success', logs: [] })
    await ex.getAccountLog()
    await ex.getAccountLog(1767323045678, 50)
    await ex.getAccountLog(undefined, 100000)
    assert.deepStrictEqual(calls[0], { sort: 'desc', count: 100 })
    assert.deepStrictEqual(calls[1], {
      sort: 'desc',
      count: 50,
      before: 1767323045678,
    })
    assert.deepStrictEqual(calls[2], { sort: 'desc', count: 500 })
    assert.strictEqual(krakenAccountLogCount(0), 1)
    assert.strictEqual(krakenAccountLogCount(-5), 1)
    assert.strictEqual(krakenAccountLogCount(NaN as any), 1)
    assert.strictEqual(krakenAccountLogCount(25.9), 25)
  })

  it('§1.6 a reply without logs is NOTOK, not an empty page', async () => {
    const { ex } = makeFutures({ result: 'success' })
    const res = await ex.getAccountLog()
    assert.strictEqual(res.status, StatusEnum.notok)
  })

  it('§1.5 Kraken spot answers NOTOK without a venue call', async () => {
    const ex: any = new KrakenExchange(Futures.null, '', '')
    ex.derivativesClient = {
      getAccountLog: async () => {
        throw new Error('must not be called')
      },
    }
    const res = await ex.getAccountLog()
    assert.strictEqual(res.status, StatusEnum.notok)
    assert.match(res.reason, /not available/)
  })

  it('§1.5 any other venue answers NOTOK via the base default', async () => {
    const ex: any = Object.create(BinanceExchange.prototype)
    const res = await ex.getAccountLog()
    assert.strictEqual(res.status, StatusEnum.notok)
    assert.strictEqual(res.data, null)
    assert.match(res.reason, /Account log is not available for this exchange/)
  })
})
