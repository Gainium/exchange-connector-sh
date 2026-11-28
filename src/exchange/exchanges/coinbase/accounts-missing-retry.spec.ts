process.env.NODE_ENV = 'testing'

/**
 * Spec 059 — a Coinbase 2xx account-list reply with no `data` array.
 *
 * Coinbase occasionally answers `GET /accounts` with a 2xx body that has no
 * account list (an empty object, or an error payload sent with a 200). The
 * balance read iterated `balances.data` unguarded and threw a bare
 * `TypeError: balances.data is not iterable`, which matched none of the
 * retryable reasons and reached the user verbatim. Same shape as the
 * malformed-candles reply (`candles is not iterable`).
 *
 * Run: `npm test` (mocha). No network — the Coinbase REST client is stubbed.
 */
import { describe, it, before } from 'mocha'
import { Futures } from '../../types'
import CoinbaseExchange from './index'

type Res = { status: string; reason: string; data: unknown }

function check(label: string, getActual: () => unknown, want: unknown) {
  it(label, () => {
    const actual = getActual()
    if (JSON.stringify(actual) !== JSON.stringify(want)) {
      throw new Error(
        `${label}: got ${JSON.stringify(actual)} want ${JSON.stringify(want)}`,
      )
    }
  })
}

/** A connector whose `listAccounts` answers the given replies in order. */
function connector(replies: unknown[]) {
  const ex = new CoinbaseExchange(
    Futures.null,
    'key',
    'secret',
  ) as unknown as {
    client: unknown
    getBalance: () => Promise<Res>
    getApiPermission: () => Promise<Res>
  }
  let calls = 0
  ex.client = {
    rest: {
      account: {
        listAccounts: () => {
          const r = replies[Math.min(calls, replies.length - 1)]
          calls++
          return Promise.resolve(r)
        },
      },
    },
  }
  return { ex, calls: () => calls }
}

const good = {
  data: [
    {
      currency: 'USDT',
      available_balance: { value: '12.5' },
      hold: { value: '0.5' },
    },
  ],
  pagination: { has_next: false },
}
// The reply carries a secret-looking value: only key names may surface.
const noAccounts = { error: 'PERMISSION_DENIED', api_secret: 'leak-me' }

describe('spec 059 — coinbase account list missing', () => {
  // §1.1 a missing list is retried, and a later good reply is used as-is.
  describe('transient', () => {
    let calls: () => number
    let res: Res
    before(async () => {
      const c = connector([noAccounts, good])
      calls = c.calls
      res = await c.ex.getBalance()
    })
    check('§1.1 transient | venue calls', () => calls(), 2)
    check('§1.1 transient | status', () => res.status, 'OK')
    check('§1.1 transient | data', () => res.data, [
      { asset: 'USDT', free: 12.5, locked: 0.5 },
    ])
  })

  // §1.2 a persistent missing list ends in a bounded, named NOTOK.
  describe('persistent', () => {
    let calls: () => number
    let res: Res
    let ms: number
    before(async () => {
      const c = connector([noAccounts])
      calls = c.calls
      const t = Date.now()
      res = await c.ex.getBalance()
      ms = Date.now() - t
    })
    check('§1.2 persistent | venue calls', () => calls(), 3)
    check('§1.2 persistent | status', () => res.status, 'NOTOK')
    check(
      '§1.2 persistent | named reason',
      () => /Coinbase balance response has no accounts/.test(res.reason),
      true,
    )
    check(
      '§1.2 persistent | not the TypeError',
      () => /not iterable/.test(res.reason),
      false,
    )
    check(
      '§1.3 persistent | top-level keys recorded',
      () => /error,api_secret/.test(res.reason),
      true,
    )
    check(
      '§1.3 persistent | no values leak',
      () => /leak-me|PERMISSION_DENIED/.test(res.reason),
      false,
    )
    check('§1.2 persistent | bounded wait', () => ms < 8000, true)
  })

  // §1.4 the permission check names the same condition instead of a TypeError.
  describe('permission check', () => {
    let res: Res
    before(async () => {
      res = await connector([{}]).ex.getApiPermission()
    })
    check('§1.4 permission | status', () => res.status, 'NOTOK')
    check(
      '§1.4 permission | named reason',
      () => /Coinbase balance response has no accounts/.test(res.reason),
      true,
    )
  })

  // §1.5 successful reads are untouched.
  describe('happy path', () => {
    let calls: () => number
    let res: Res
    let perm: Res
    before(async () => {
      const c = connector([good])
      calls = c.calls
      res = await c.ex.getBalance()
      perm = await connector([good]).ex.getApiPermission()
    })
    check('§1.5 happy | venue calls', () => calls(), 1)
    check('§1.5 happy | data', () => res.data, [
      { asset: 'USDT', free: 12.5, locked: 0.5 },
    ])
    check('§1.5 happy | permission', () => perm.data, true)
    check('§1.5 happy | permission status', () => perm.status, 'OK')
  })
})
