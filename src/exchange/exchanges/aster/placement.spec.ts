process.env.NODE_ENV = 'testing'

/**
 * A placement must never end with two live orders, and must never be written
 * off while it may be live. Regression specs for the lost-answer paths:
 *
 * - Aster answers a duplicate client order id with `-4015 Client order id is
 *   not valid.`, word for word the refusal of an over-long id. main-app reads
 *   that wording as a FORMAT refusal: it writes the order off and re-sends it
 *   under a new id while the original stays live. A lost answer → lookup that
 *   cannot see the order yet → re-send → `-4015` used to end exactly there.
 * - An inconclusive lookup must stop, not re-send (main-app's own rule).
 * - Every "outcome unknown" reason must carry a word main-app reads as
 *   ambiguous, so the order is looked up before it is written off.
 *
 * Plus: rate-limit answers feed the shared limiter, a hung request times out
 * as "unknown", and account fills read back with their fees as charged.
 */
import { describe, it, beforeEach } from 'mocha'
import assert from 'node:assert/strict'
import * as fs from 'fs'
import * as path from 'path'
import AsterExchange from './index'
import {
  ASTER_AMBIGUOUS_PREFIX,
  ASTER_DUPLICATE_CLIENT_ID_REASON,
  describeAsterRefusal,
} from './errors'
import { parseRetryAfter } from './asterClient'
import limitHelper from './limit'
import { Futures, PositionSide, StatusEnum } from '../../types'

const FIX = path.join(__dirname, 'fixtures')
type Fixture = {
  status: number
  body: unknown
  headers?: Record<string, string>
}
const fixture = (name: string): Fixture =>
  JSON.parse(fs.readFileSync(path.join(FIX, `${name}.json`), 'utf8'))

const KEY = '0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318'
const USER = '0x63FaC9201494f0bd17B9892B9fae4d52fe3BD377'

/** The words main-app's `isAmbiguousOrderFailure` matches (utils/exchange.ts). */
const MAIN_APP_AMBIGUOUS = [
  'socket hang up',
  'fetch failed',
  'timeout',
  'internal server error',
  'server error',
  'bad gateway',
  'service unavailable',
  'exchange connector |',
]
const mainAppReadsAmbiguous = (reason: string) =>
  MAIN_APP_AMBIGUOUS.some((m) => reason.toLowerCase().includes(m))
/** main-app's format-refusal branch: write off + re-send under a new id. */
const mainAppReadsFormatRefusal = (reason: string) =>
  reason.toLowerCase().includes('client order id is not valid')
/** main-app's "venue already has it" branch: look it up, adopt it. */
const mainAppReadsDuplicate = (reason: string) =>
  reason.toLowerCase().includes('duplicate clientorderid')

type Step = Fixture | Error
const NOT_FOUND = fixture('order-query-unknown') // -2013
const DUPLICATE = fixture('refusal-duplicate-clientid') // -4015
const PLACED = fixture('order-limit-new')
const HTTP_503: Fixture = { status: 503, body: '' }
const HANG_UP = () => new Error('socket hang up')

/**
 * An adapter whose POST /fapi/v3/order and GET /fapi/v3/order answer from a
 * script, one step per call (the last step repeats).
 */
const scripted = (
  posts: (Step | (() => Step))[],
  gets: (Step | (() => Step))[],
) => {
  const ex = new AsterExchange(Futures.usdm, USER, KEY)
  ;(ex as unknown as { retry: number }).retry = 3
  let n = 1797260460600000
  ex.client.nonce = async () => n++
  const seq: string[] = []
  const take = (q: (Step | (() => Step))[]) => {
    const s = q.length > 1 ? q.shift() : q[0]
    return typeof s === 'function' ? s() : s
  }
  ex.client.fetchImpl = async (url, init) => {
    const u = new URL(url)
    seq.push(`${init.method} ${u.pathname}`)
    const step =
      init.method === 'POST'
        ? take(posts)
        : u.pathname === '/fapi/v3/order'
          ? take(gets)
          : PLACED
    if (step instanceof Error) throw step
    return {
      status: step.status,
      text: async () =>
        typeof step.body === 'string' ? step.body : JSON.stringify(step.body),
      headers: {
        forEach: (cb: (v: string, k: string) => void) =>
          Object.entries(step.headers ?? {}).forEach(([k, v]) => cb(v, k)),
      },
    }
  }
  return { ex, seq }
}

const ORDER = {
  symbol: 'BTCUSDT',
  side: 'BUY' as const,
  quantity: 0.001,
  price: 46240.1,
  newClientOrderId: 'gtestmxneh2jxa4z4',
  type: 'LIMIT' as const,
  positionSide: PositionSide.BOTH,
}

/** Run with the adapter's sleeps short-circuited. */
async function fast<T>(fn: () => Promise<T>): Promise<T> {
  const st = global.setTimeout
  ;(global as unknown as { setTimeout: unknown }).setTimeout = ((
    cb: () => void,
  ) => st(cb, 0)) as unknown
  try {
    return await fn()
  } finally {
    global.setTimeout = st
  }
}

beforeEach(() => limitHelper.reset())

describe('aster placement: a lost answer never ends in two live orders', () => {
  it('lost answer + lookup 503 → stops, reported as unknown, never re-sent (reviewer repro)', async () => {
    const { ex, seq } = scripted([HANG_UP, DUPLICATE], [HTTP_503])
    const res = await fast(() => ex.openOrder(ORDER))
    assert.equal(res.status, StatusEnum.notok)
    assert.deepEqual(seq, ['POST /fapi/v3/order', 'GET /fapi/v3/order'])
    assert.ok(mainAppReadsAmbiguous(res.reason), res.reason)
    assert.ok(!mainAppReadsFormatRefusal(res.reason), res.reason)
    assert.ok(res.reason.includes(ASTER_AMBIGUOUS_PREFIX))
  })

  it('lost answer + lookup not found (lag) → re-send → -4015 → lookup finds it → that order', async () => {
    const { ex, seq } = scripted([HANG_UP, DUPLICATE], [NOT_FOUND, PLACED])
    const res = await fast(() => ex.openOrder(ORDER))
    assert.equal(res.status, StatusEnum.ok)
    assert.equal(res.data.orderId, '2511185311')
    assert.deepEqual(seq, [
      'POST /fapi/v3/order',
      'GET /fapi/v3/order',
      'POST /fapi/v3/order',
      'GET /fapi/v3/order',
    ])
  })

  it('-4015 and the venue still cannot show it → "Duplicate clientOrderId", never the format wording', async () => {
    const { ex, seq } = scripted([HANG_UP, DUPLICATE], [NOT_FOUND])
    const res = await fast(() => ex.openOrder(ORDER))
    assert.equal(res.status, StatusEnum.notok)
    assert.ok(res.reason.startsWith(ASTER_DUPLICATE_CLIENT_ID_REASON))
    assert.ok(mainAppReadsDuplicate(res.reason), res.reason)
    assert.ok(!mainAppReadsFormatRefusal(res.reason), res.reason)
    assert.equal(seq.filter((x) => x.startsWith('POST')).length, 2)
  })

  it("main-app's own re-send hitting -4015 (first POST of this call) → looked up and adopted", async () => {
    const { ex, seq } = scripted([DUPLICATE], [PLACED])
    const res = await fast(() => ex.openOrder(ORDER))
    assert.equal(res.status, StatusEnum.ok)
    assert.deepEqual(seq, ['POST /fapi/v3/order', 'GET /fapi/v3/order'])
  })

  it('-4015 for an id over 36 characters is a real format refusal: verbatim, no lookup', async () => {
    const { ex, seq } = scripted([fixture('refusal-clientid-length')], [PLACED])
    const res = await fast(() =>
      ex.openOrder({ ...ORDER, newClientOrderId: 'g'.repeat(37) }),
    )
    assert.equal(res.status, StatusEnum.notok)
    assert.equal(res.reason, 'Client order id is not valid.')
    assert.deepEqual(seq, ['POST /fapi/v3/order'])
  })

  it('an order without a client id is sent once: no lookup, no re-send, reported as unknown', async () => {
    const { ex, seq } = scripted([HANG_UP, PLACED], [PLACED])
    const res = await fast(() =>
      ex.openOrder({ ...ORDER, newClientOrderId: undefined }),
    )
    assert.equal(res.status, StatusEnum.notok)
    assert.deepEqual(seq, ['POST /fapi/v3/order'])
    assert.ok(mainAppReadsAmbiguous(res.reason), res.reason)
  })

  it('every attempt 503 + lookups say not found → ends as unknown (marker), after a final lookup', async () => {
    const { ex, seq } = scripted([HTTP_503], [NOT_FOUND])
    const res = await fast(() => ex.openOrder(ORDER))
    assert.equal(res.status, StatusEnum.notok)
    assert.ok(mainAppReadsAmbiguous(res.reason), res.reason)
    // 3 attempts, each followed by a lookup; the last lookup is the final one.
    assert.deepEqual(seq, [
      'POST /fapi/v3/order',
      'GET /fapi/v3/order',
      'POST /fapi/v3/order',
      'GET /fapi/v3/order',
      'POST /fapi/v3/order',
      'GET /fapi/v3/order',
    ])
  })

  it('-1001 / -1006 / -1007 and a bare 5xx all read as unknown to main-app', () => {
    for (const [code, http] of [
      [-1001, 400],
      [-1006, 400],
      [-1007, 408],
      [503, 503],
      [504, 504],
      [0, 0],
    ]) {
      const r = describeAsterRefusal(code, `x${code}`, http)
      assert.equal(r.ambiguous, true, `${code}`)
      assert.ok(mainAppReadsAmbiguous(r.reason), `${code}: ${r.reason}`)
    }
    // A definitive refusal is NOT ambiguous.
    assert.ok(!describeAsterRefusal(-2019, 'Margin is insufficient.').ambiguous)
  })

  it('-1007 with the order on the book → the order, not a write-off', async () => {
    const backendTimeout: Fixture = {
      status: 408,
      body: {
        code: -1007,
        msg: 'Timeout waiting for response from backend server.',
      },
    }
    const { ex } = scripted([backendTimeout], [PLACED])
    const res = await fast(() => ex.openOrder(ORDER))
    assert.equal(res.status, StatusEnum.ok)
    assert.equal(res.data.clientOrderId, 'gtestmxneh2jxa4z4')
  })

  it('a definitive refusal before the book (Nonce used) is re-sent without a lookup', async () => {
    const nonce: Fixture = {
      status: 400,
      body: { code: -1000, msg: 'Nonce used' },
    }
    const { ex, seq } = scripted([nonce, PLACED], [PLACED])
    const res = await fast(() => ex.openOrder(ORDER))
    assert.equal(res.status, StatusEnum.ok)
    assert.deepEqual(seq, ['POST /fapi/v3/order', 'POST /fapi/v3/order'])
  })
})

describe('aster request timeout', () => {
  it('a request with no answer is aborted and reported as an unknown outcome', async () => {
    const ex = new AsterExchange(Futures.usdm, USER, KEY)
    ;(ex as unknown as { retry: number }).retry = 1
    ex.client.nonce = async () => 1
    ex.client.timeoutMs = 50
    let aborted = false
    ex.client.fetchImpl = (_url, init) =>
      new Promise((_, reject) => {
        init.signal?.addEventListener('abort', () => {
          aborted = true
          reject(init.signal?.reason)
        })
      })
    const res = await ex.openOrder({ ...ORDER, newClientOrderId: undefined })
    assert.equal(aborted, true)
    assert.equal(res.status, StatusEnum.notok)
    assert.match(res.reason, /request timeout after 50 ms/)
    assert.ok(mainAppReadsAmbiguous(res.reason), res.reason)
  })

  it("the default deadline is below the balancer's 10 s", () => {
    const ex = new AsterExchange(Futures.usdm, USER, KEY)
    assert.ok(ex.client.timeoutMs > 0 && ex.client.timeoutMs < 10_000)
  })
})

describe('aster rate limits feed the shared limiter', () => {
  const readWith = async (answer: Fixture) => {
    const ex = new AsterExchange(Futures.usdm, USER, KEY)
    ;(ex as unknown as { retry: number }).retry = 1
    ex.client.nonce = async () => 1
    let calls = 0
    ex.client.fetchImpl = async () => {
      calls++
      return {
        status: answer.status,
        text: async () => JSON.stringify(answer.body),
        headers: {
          forEach: (cb: (v: string, k: string) => void) =>
            Object.entries(answer.headers ?? {}).forEach(([k, v]) => cb(v, k)),
        },
      }
    }
    const res = await ex.getAllOpenOrders('BTCUSDT')
    return { res, calls }
  }

  it('429 with Retry-After blocks every caller until it passes, and publishes full weight', async () => {
    const { res } = await readWith({
      status: 429,
      body: { code: -1003, msg: 'Too many requests.' },
      headers: { 'Retry-After': '7' },
    })
    assert.equal(res.status, StatusEnum.notok)
    const wait = limitHelper.reserve(1, 0)
    assert.ok(wait > 6_000 && wait <= 7_000, `${wait}`)
    assert.equal(
      limitHelper.getUsage().find((u) => u.type === 'weight').value,
      1,
    )
  })

  it('-1003 "banned until <ms>" blocks until that time', async () => {
    const until = Date.now() + 30_000
    await readWith({
      status: 400,
      body: {
        code: -1003,
        msg: `Way too many requests; IP banned until ${until}.`,
      },
    })
    const wait = limitHelper.reserve(1, 0)
    assert.ok(wait > 29_000 && wait <= 30_000, `${wait}`)
  })

  it('418 is never retried and blocks the limiter', async () => {
    const r = describeAsterRefusal(418, 'banned', 418)
    assert.equal(r.retry, false)
    assert.ok(r.backoffMs >= 60_000)
    const { res, calls } = await readWith({ status: 418, body: '' })
    assert.equal(calls, 1)
    assert.equal(res.status, StatusEnum.notok)
    assert.ok(limitHelper.reserve(1, 0) > 60_000)
  })

  it('Retry-After parses seconds and HTTP dates', () => {
    assert.equal(parseRetryAfter('3'), 3000)
    const now = Date.parse('2026-12-14T10:00:00Z')
    assert.equal(parseRetryAfter('Mon, 14 Dec 2026 10:00:05 GMT', now), 5000)
    assert.equal(parseRetryAfter(undefined), undefined)
  })
})

describe('aster account fills', () => {
  it('reads userTrades, attributes them to client ids, keeps an ASTER fee as charged', async () => {
    const ex = new AsterExchange(Futures.usdm, USER, KEY)
    ex.client.nonce = async () => 1
    const seen: string[] = []
    ex.client.fetchImpl = async (url) => {
      const u = new URL(url)
      seen.push(`${u.pathname}?${u.searchParams.get('orderId') ?? ''}`)
      const f =
        u.pathname === '/fapi/v3/userTrades'
          ? fixture('userTrades')
          : fixture('order-market-query')
      return {
        status: f.status,
        text: async () => JSON.stringify(f.body),
        headers: { forEach: () => undefined },
      }
    }
    const res = await ex.getAccountFills(Date.now(), 'BTCUSDT')
    assert.equal(res.status, StatusEnum.ok)
    const trade = (
      fixture('userTrades').body as { id: number; orderId: number }[]
    )[0]
    assert.equal(res.data.length, 1)
    const f = res.data[0]
    assert.equal(f.fillId, `${trade.id}`)
    assert.equal(f.orderId, `${trade.orderId}`)
    assert.equal(f.clientOrderId, 'gtestmxneh8n9eq9k')
    assert.equal(f.source, 'API')
    assert.equal(f.side, 'BUY')
    assert.equal(f.fee, undefined) // not in the quote coin
    assert.equal(f.feeAsset, 'ASTER')
    assert.equal(f.feeCharged, '0.04535793')
    assert.deepEqual(seen, [
      '/fapi/v3/userTrades?',
      `/fapi/v3/order?${trade.orderId}`,
    ])
  })

  it('no symbol → empty, no call', async () => {
    const ex = new AsterExchange(Futures.usdm, USER, KEY)
    ex.client.fetchImpl = async () => {
      throw new Error('should not call')
    }
    const res = await ex.getAccountFills(Date.now())
    assert.deepEqual(res.data, [])
  })
})
