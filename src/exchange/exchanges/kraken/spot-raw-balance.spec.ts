process.env.NODE_ENV = 'testing'

/**
 * Spec `065` — `/balanceRaw`: Kraken spot BalanceEx rows before the
 * free/locked reduction. Driven over the REAL `getRawBalance` with the Kraken
 * client stubbed. Quantities are synthetic because this file is public.
 *
 * Run: `npm test` (mocha). No network / auth needed.
 */
import { describe, it } from 'mocha'
import assert from 'assert'
import { Futures, StatusEnum } from '../../types'
import KrakenExchange from './index'
import BinanceExchange from '../binance'

function makeExchange(rows: Record<string, Record<string, string>>) {
  const ex: any = new KrakenExchange(Futures.null, '', '')
  ex.checkLimits = async () => undefined
  ex.retry = 0
  ex.symbolMapper = {
    getActualAssetName: (a: string) => (a === 'ZUSD' ? 'USD' : a),
  }
  let calls = 0
  ex.spotClient = {
    getExtendedBalance: async () => {
      calls++
      return { error: [], result: rows }
    },
  }
  return { ex, calls: () => calls }
}

describe('Kraken spot raw balance (spec 065)', () => {
  it('§1.1 §1.4 returns the four venue fields unreduced, missing as "0", nothing else', async () => {
    const { ex, calls } = makeExchange({
      ZUSD: {
        balance: '100.0000',
        credit: '50.0000',
        credit_used: '20.0000',
        hold_trade: '30.0000',
        secret_extra: 'x',
      } as any,
      BTC: { balance: '0.5' },
    })
    const res = await ex.getRawBalance()
    assert.strictEqual(res.status, StatusEnum.ok)
    assert.strictEqual(calls(), 1)
    const by = Object.fromEntries(res.data.map((b: any) => [b.asset, b]))
    assert.deepStrictEqual(by.USD, {
      asset: 'USD',
      balance: '100.0000',
      credit: '50.0000',
      credit_used: '20.0000',
      hold_trade: '30.0000',
    })
    assert.deepStrictEqual(by.BTC, {
      asset: 'BTC',
      balance: '0.5',
      credit: '0',
      credit_used: '0',
      hold_trade: '0',
    })
  })

  it('§1.5 the same rows still reduce to free/locked on /balance', async () => {
    const { ex } = makeExchange({
      ZUSD: {
        balance: '100',
        credit: '50',
        credit_used: '20',
        hold_trade: '30',
      },
    })
    const res = await ex.getBalance()
    assert.deepStrictEqual(res.data, [{ asset: 'USD', free: 100, locked: 30 }])
  })

  it('§1.3 Kraken futures answers NOTOK without a venue call', async () => {
    const ex: any = new KrakenExchange(Futures.usdm, '', '')
    ex.spotClient = {
      getExtendedBalance: async () => {
        throw new Error('must not be called')
      },
    }
    const res = await ex.getRawBalance()
    assert.strictEqual(res.status, StatusEnum.notok)
    assert.match(res.reason, /not available/)
  })

  it('§1.3 any other venue answers NOTOK via the base default', async () => {
    const ex: any = Object.create(BinanceExchange.prototype)
    const res = await ex.getRawBalance()
    assert.strictEqual(res.status, StatusEnum.notok)
    assert.strictEqual(res.data, null)
    assert.match(res.reason, /not available for this exchange/)
  })
})
