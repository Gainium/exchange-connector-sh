process.env.NODE_ENV = 'testing'

/**
 * Spec 068: a cancel Bitget accepted whose order still reads back open writes
 * one diagnostic line. Everything else about a cancel stays as it was.
 *
 * Run: `npm test` (mocha). No network: the REST clients are stubbed. SYNTHETIC
 * key material only.
 */
import { describe, it } from 'mocha'
import { strict as assert } from 'assert'
import { Logger } from '@nestjs/common'
import { Futures, StatusEnum } from '../../types'
import BitgetExchange from './index'

const MARK = 'cancel accepted but order reads back open'
const KEY = 'FAKEAPIKEYAAAA1111'
const SECRET = 'FAKEAPISECRETBBBB2222'
const PASS = 'FAKEPASSPHRASECCCC3333'
const SIGN = 'FAKESIGNATUREDDDD4444'

type Path = {
  name: string
  futures?: boolean
  uta?: boolean
  byId?: boolean
  endpoint: string
  request: Record<string, string>
}

const PATHS: Path[] = [
  {
    name: 'classic spot by client id',
    endpoint: '/api/v2/spot/trade/cancel-order',
    request: { symbol: 'BTCUSDT', clientOid: 'cid-1' },
  },
  {
    name: 'classic spot by order id',
    byId: true,
    endpoint: '/api/v2/spot/trade/cancel-order',
    request: { symbol: 'BTCUSDT', orderId: 'oid-1' },
  },
  {
    name: 'classic futures by client id',
    futures: true,
    endpoint: '/api/v2/mix/order/cancel-order',
    request: {
      symbol: 'BTCUSDT',
      productType: 'USDT-FUTURES',
      clientOid: 'cid-1',
    },
  },
  {
    name: 'classic futures by order id',
    futures: true,
    byId: true,
    endpoint: '/api/v2/mix/order/cancel-order',
    request: {
      symbol: 'BTCUSDT',
      productType: 'USDT-FUTURES',
      orderId: 'oid-1',
    },
  },
  {
    name: 'unified by client id',
    uta: true,
    endpoint: '/api/v3/trade/cancel-order',
    request: { category: 'SPOT', clientOid: 'cid-1' },
  },
  {
    name: 'unified by order id',
    uta: true,
    byId: true,
    endpoint: '/api/v3/trade/cancel-order',
    request: { category: 'SPOT', orderId: 'oid-1' },
  },
]

type Setup = { status?: string; refuse?: boolean; readFails?: boolean }

function setup(path: Path, { status = 'live', refuse, readFails }: Setup = {}) {
  const ex = new BitgetExchange(
    path.futures ? Futures.usdm : Futures.null,
    KEY,
    SECRET,
    PASS,
  ) as any
  ex.checkLimits = async (_: string, __: number, t: unknown) => t
  ex.byAccountMode = (classic: () => unknown, uta: () => unknown) =>
    path.uta ? uta() : classic()

  const calls: { name: string; params: any }[] = []
  // What a transport could staple on: none of it may be logged.
  const leaky = {
    headers: { 'ACCESS-KEY': KEY, 'ACCESS-SIGN': SIGN },
    config: { apiKey: KEY, apiSecret: SECRET, apiPass: PASS, sign: SIGN },
  }
  const cancel = async (params: any) => {
    calls.push({ name: 'cancel', params })
    if (refuse) {
      throw { code: 400, body: { code: '43001', msg: 'order refused' } }
    }
    return {
      code: '00000',
      msg: 'success',
      requestTime: 1700000000123,
      data: { orderId: 'oid-1', clientOid: 'cid-1' },
      ...leaky,
    }
  }
  const order = {
    symbol: 'BTCUSDT',
    category: 'SPOT',
    orderId: 'oid-1',
    clientOid: 'cid-1',
    price: '10',
    size: '2',
    qty: '2',
    orderType: 'limit',
    side: 'sell',
    status,
    state: status,
    orderStatus: status,
    baseVolume: '0.5',
    cumExecQty: '0.5',
    quoteVolume: '5',
    cumExecValue: '5',
    cTime: '1700000000000',
    uTime: '1700000000000',
    createdTime: '1700000000000',
    updatedTime: '1700000000000',
    feeDetail: path.uta ? [] : '',
  }
  const read = (list: boolean) => async (params: any) => {
    calls.push({ name: 'read', params })
    if (readFails) {
      throw { code: 400, body: { code: '40001', msg: 'read refused' } }
    }
    return { code: '00000', msg: 'success', data: list ? [order] : order }
  }
  const secrets = { apiKey: KEY, apiSecret: SECRET, apiPass: PASS, sign: SIGN }
  ex.client = {
    options: secrets,
    spotCancelOrder: cancel,
    futuresCancelOrder: cancel,
    getSpotOrder: read(true),
    getFuturesOrder: read(false),
  }
  ex.orderClient = {
    options: secrets,
    cancelOrderV3: cancel,
    getOrderInfoV3: read(false),
  }
  const run = () =>
    path.byId
      ? ex.cancelOrderByOrderIdAndSymbol({
          symbol: 'BTCUSDT',
          orderId: 'oid-1',
        })
      : ex.cancelOrder({ symbol: 'BTCUSDT', newClientOrderId: 'cid-1' })
  return { ex, calls, run }
}

/** Run with Logger captured; `broken` makes every level throw. */
async function capture(run: () => Promise<any>, broken = false) {
  const lines: string[] = []
  const levels = ['log', 'warn', 'error', 'debug', 'verbose'] as const
  const orig = levels.map((l) => (Logger as any)[l])
  levels.forEach((l) => {
    ;(Logger as any)[l] = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '))
      if (broken) {
        throw new Error('logger down')
      }
    }
  })
  try {
    return { res: await run(), lines }
  } finally {
    levels.forEach((l, i) => ((Logger as any)[l] = orig[i]))
  }
}

const marked = (lines: string[]) => lines.filter((l) => l.includes(MARK))

/** The result must be exactly the object the read-back produced. */
function spyReadBack(ex: any) {
  const seen: { value: unknown; json: string }[] = []
  for (const m of ['spot_getOrder', 'futures_getOrder', 'uta_getOrder']) {
    const orig = ex[m].bind(ex)
    ex[m] = async (...a: unknown[]) => {
      const value = await orig(...a)
      seen.push({ value, json: JSON.stringify(value) })
      return value
    }
  }
  return seen
}

function checkUnchanged(
  res: unknown,
  seen: ReturnType<typeof spyReadBack>,
  calls: { name: string }[],
) {
  assert.equal(seen.length, 1)
  assert.equal(res, seen[0].value)
  assert.equal(JSON.stringify(res), seen[0].json)
  assert.deepEqual(
    calls.map((c) => c.name),
    ['cancel', 'read'],
  )
}

describe('bitget cancel accepted but read back open (spec 068)', () => {
  for (const path of PATHS) {
    describe(path.name, () => {
      it('logs one line with the reply and the read-back (§1.1, §1.4, §1.5)', async () => {
        const { ex, calls, run } = setup(path)
        const seen = spyReadBack(ex)
        const { res, lines } = await capture(run)

        assert.equal(res.status, StatusEnum.ok)
        assert.equal(res.data.status, 'NEW')
        checkUnchanged(res, seen, calls)
        assert.deepEqual(calls[0].params, path.request)

        const hits = marked(lines)
        assert.equal(hits.length, 1, `lines: ${JSON.stringify(lines)}`)
        assert.ok(!hits[0].includes('\n'))
        const { readBackAfterMs, ...rest } = JSON.parse(
          hits[0].slice(hits[0].indexOf('{')),
        )
        assert.ok(Number.isInteger(readBackAfterMs) && readBackAfterMs >= 0)
        assert.deepEqual(rest, {
          symbol: 'BTCUSDT',
          endpoint: path.endpoint,
          sent: path.request,
          reply: {
            code: '00000',
            msg: 'success',
            requestTime: 1700000000123,
            orderId: 'oid-1',
            clientOid: 'cid-1',
          },
          readBack: { orderId: 'oid-1', status: 'NEW', executedQty: '0.5' },
        })
        for (const secret of [KEY, SECRET, PASS, SIGN]) {
          assert.ok(!lines.join('\n').includes(secret), 'credential logged')
        }
      })

      it('logs a partially filled read-back (§1.1)', async () => {
        const { run } = setup(path, { status: 'partially_filled' })
        const { lines } = await capture(run)
        assert.equal(marked(lines).length, 1)
      })

      // Classic spells it `canceled`, v3 `cancelled`.
      for (const status of [path.uta ? 'cancelled' : 'canceled', 'filled']) {
        it(`logs nothing when it reads back ${status} (§1.2)`, async () => {
          const { ex, calls, run } = setup(path, { status })
          const seen = spyReadBack(ex)
          const { res, lines } = await capture(run)
          assert.deepEqual(lines, [])
          checkUnchanged(res, seen, calls)
        })
      }

      it('logs nothing when the read-back fails (§1.2)', async () => {
        const { run } = setup(path, { readFails: true })
        const { res, lines } = await capture(run)
        assert.equal(res.status, StatusEnum.notok)
        assert.equal(marked(lines).length, 0)
      })

      it('leaves a refused cancel as it was (§1.3)', async () => {
        const { calls, run } = setup(path, { refuse: true })
        const { res, lines } = await capture(run)
        assert.equal(res.status, StatusEnum.notok)
        assert.equal(res.data, null)
        assert.ok(`${res.reason}`.includes('order refused'))
        assert.equal(marked(lines).length, 0)
        assert.deepEqual(
          calls.map((c) => c.name),
          ['cancel'],
        )
      })

      it('a failing logger does not affect the cancel (§1.5)', async () => {
        const { ex, calls, run } = setup(path)
        const seen = spyReadBack(ex)
        const { res, lines } = await capture(run, true)
        assert.equal(marked(lines).length, 1)
        checkUnchanged(res, seen, calls)
      })
    })
  }
})
