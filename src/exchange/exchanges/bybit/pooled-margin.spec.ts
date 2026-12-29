process.env.NODE_ENV = 'testing'

/**
 * Spec `specs/079.bybit-cross-margin-collateral-funds-linear.md`.
 *
 * Run: `npm test` (mocha). No network — the REST client is stubbed.
 */
import { describe, it } from 'mocha'
import { Futures, StatusEnum } from '../../types'
import BybitExchange from './index'

function stub(
  futures: Futures | null,
  o: {
    marginMode?: string
    status?: number
    available?: string
    accountType?: string
    infoCode?: number
  } = {},
) {
  const calls: string[] = []
  const ex = new BybitExchange(futures as Futures, 'k', 's') as any
  ex.retry = 0
  ex.checkLimits = async () => undefined
  ex.client = {
    getAccountInfo: async () => {
      calls.push('info')
      return {
        retCode: o.infoCode ?? 0,
        retMsg: o.infoCode ? 'refused' : 'OK',
        result: {
          marginMode: o.marginMode ?? 'REGULAR_MARGIN',
          unifiedMarginStatus: o.status ?? 6,
        },
      }
    },
    getWalletBalance: async () => {
      calls.push('wallet')
      return {
        retCode: 0,
        retMsg: 'OK',
        result: {
          list: [
            {
              accountType: o.accountType ?? 'UNIFIED',
              totalAvailableBalance: o.available ?? '209.5',
              // BTC only: no USDT row at all.
              coin: [{ coin: 'BTC', walletBalance: '0.0047' }],
            },
          ],
        },
      }
    },
  }
  return { ex, calls }
}

function same(label: string, actual: unknown, want: unknown) {
  if (JSON.stringify(actual) !== JSON.stringify(want))
    throw new Error(
      `${label}: got ${JSON.stringify(actual)}, want ${JSON.stringify(want)}`,
    )
}

async function pool(ex: any) {
  const res = await ex.getMarginAvailableUsd()
  same('status', res.status, StatusEnum.ok)
  return res.data
}

describe('bybit getMarginAvailableUsd — cross margin collateral funds linear contracts', () => {
  it('§3.1 BTC and no USDT, cross margin: the account available balance', async () => {
    same('pool', await pool(stub(Futures.usdm).ex), 209.5)
  })

  it('§3.1 UTA 1.0 accounts are unified for linear too', async () => {
    same('pool', await pool(stub(Futures.usdm, { status: 3 }).ex), 209.5)
  })

  it('§3.2 isolated and portfolio margin: null, and the wallet is not read', async () => {
    for (const marginMode of ['ISOLATED_MARGIN', 'PORTFOLIO_MARGIN']) {
      const { ex, calls } = stub(Futures.usdm, { marginMode })
      same(marginMode, await pool(ex), null)
      same('calls', calls, ['info'])
    }
  })

  it('§3.2 spot, inverse and classic accounts: null', async () => {
    const spot = stub(null)
    same('spot', await pool(spot.ex), null)
    same('spot calls', spot.calls, [])
    same('inverse', await pool(stub(Futures.coinm).ex), null)
    same('classic', await pool(stub(Futures.usdm, { status: 1 }).ex), null)
  })

  it('§3.3 a negative figure is 0, an empty one is null', async () => {
    same(
      'negative',
      await pool(stub(Futures.usdm, { available: '-1.37' }).ex),
      0,
    )
    same('empty', await pool(stub(Futures.usdm, { available: '' }).ex), null)
  })

  it('§3.4 the mode is read for the call, not taken from the cache', async () => {
    const { ex } = stub(Futures.usdm, { marginMode: 'ISOLATED_MARGIN' })
    ex.marginMode = 'REGULAR_MARGIN'
    same('pool', await pool(ex), null)
  })

  it('§3.5 a refused read is an error, not a figure', async () => {
    const { ex } = stub(Futures.usdm, { infoCode: 10003 })
    same('status', (await ex.getMarginAvailableUsd()).status, StatusEnum.notok)
  })
})
