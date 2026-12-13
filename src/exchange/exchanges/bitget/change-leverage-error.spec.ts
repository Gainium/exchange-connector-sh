process.env.NODE_ENV = 'testing'

/**
 * Classic-account leverage change on a key Bitget refuses (deleted key, missing
 * permission). The account-asset read that precedes the leverage call rejects;
 * the outer `catch` in `classic_futures_changeLeverage` used to build the
 * error result without returning it, so the method resolved `undefined` and
 * `byAccountMode` threw `TypeError: Cannot read properties of undefined
 * (reading 'status')`. Nest answered 500 and the caller saw "Internal Server
 * Error" instead of Bitget's reason.
 *
 * Also covers the isolated + hedge branch: both per-side calls must be awaited
 * and a refusal must reach the caller rather than be dropped.
 *
 * Run: `npm test` (mocha). No network — the REST clients are stubbed.
 */
import { describe, it } from 'mocha'
import { Futures, StatusEnum } from '../../types'
import BitgetExchange from './index'

const APIKEY_GONE = 'apikey does not exist'

function stubExchange(client: Record<string, unknown>) {
  // A distinct key per stub so the process-wide account-mode cache is clean.
  const ex = new BitgetExchange(
    Futures.usdm,
    `k-${Math.random()}`,
    's',
    'p',
  ) as any
  // Classic account: v3 settings is refused with a Bitget business error.
  ex.orderClient = {
    getAccountSettingsV3: async () => {
      throw { code: 400, body: { code: '40084', msg: 'classic account' } }
    },
  }
  ex.client = client
  return ex
}

function check(cond: boolean, msg: string) {
  if (!cond) {
    throw new Error(msg)
  }
}

describe('bitget classic futures_changeLeverage error path', () => {
  it('resolves NOTOK with the venue reason when the account read is refused', async () => {
    const ex = stubExchange({
      getFuturesAccountAsset: async () => {
        throw { code: 400, body: { code: '40014', msg: APIKEY_GONE } }
      },
      setFuturesLeverage: async () => {
        throw new Error('must not be reached')
      },
    })
    const res = await ex.futures_changeLeverage('BTCUSDT', 10)
    check(res !== undefined, 'resolved undefined')
    check(
      res.status === StatusEnum.notok,
      `status ${JSON.stringify(res?.status)}`,
    )
    check(
      `${res.reason}`.toLowerCase().includes(APIKEY_GONE),
      `reason ${JSON.stringify(res.reason)}`,
    )
  })

  it('resolves NOTOK when a per-side call on an isolated hedge account is refused', async () => {
    const sides: string[] = []
    const ex = stubExchange({
      getFuturesAccountAsset: async () => ({
        code: '00000',
        data: { marginMode: 'isolated', posMode: 'hedge_mode' },
      }),
      setFuturesLeverage: async (p: { holdSide: string }) => {
        sides.push(p.holdSide)
        if (p.holdSide === 'short') {
          throw { code: 400, body: { code: '40014', msg: APIKEY_GONE } }
        }
        return { code: '00000', data: {} }
      },
    })
    const res = await ex.futures_changeLeverage('BTCUSDT', 10)
    check(
      JSON.stringify(sides) === '["long","short"]',
      `sides ${JSON.stringify(sides)}`,
    )
    check(
      res?.status === StatusEnum.notok,
      `status ${JSON.stringify(res?.status)}`,
    )
    check(
      `${res.reason}`.toLowerCase().includes(APIKEY_GONE),
      `reason ${JSON.stringify(res.reason)}`,
    )
  })

  it('resolves OK after both per-side calls succeed on an isolated hedge account', async () => {
    const sides: string[] = []
    const ex = stubExchange({
      getFuturesAccountAsset: async () => ({
        code: '00000',
        data: { marginMode: 'isolated', posMode: 'hedge_mode' },
      }),
      setFuturesLeverage: async (p: { holdSide: string }) => {
        await new Promise((r) => setTimeout(r, 5))
        sides.push(p.holdSide)
        return { code: '00000', data: {} }
      },
    })
    const res = await ex.futures_changeLeverage('BTCUSDT', 10)
    check(res?.status === StatusEnum.ok, `status ${JSON.stringify(res)}`)
    check(res.data === 10, `data ${res.data}`)
    check(
      JSON.stringify(sides) === '["long","short"]',
      `sides settled before return: ${JSON.stringify(sides)}`,
    )
  })

  it('byAccountMode answers NOTOK when a classic method resolves no result', async () => {
    const ex = stubExchange({})
    const res = await ex.byAccountMode(
      async () => undefined,
      async () => {
        throw new Error('uta must not run')
      },
    )
    check(
      res?.status === StatusEnum.notok,
      `status ${JSON.stringify(res?.status)}`,
    )
  })
})
