process.env.NODE_ENV = 'testing'

/**
 * Spec 083 — a request held back by a rate limiter goes out when its window
 * rolls over, not a full window later.
 *
 * The limiters answer "wait until the window ends", so a caller that wakes on
 * time asks again at exactly `window start + frame`. That instant belongs to
 * the new window.
 *
 * No network: each case loads its own copy of the real limiter under a fake
 * clock, and the Binance start-up reads are left hanging.
 */
import assert from 'node:assert/strict'
import { mock } from 'node:test'
import { afterEach, beforeEach, describe, it } from 'mocha'
import { MainClient } from 'binance'

const MINUTE = 60_000
/** An 11 s order window does not line up with a minute, so start on both. */
const EPOCH = Math.ceil(1_798_000_000_000 / (11 * MINUTE)) * 11 * MINUTE

const load = (venue: string) => {
  const path = require.resolve(`./${venue}/limit`)
  const cached = require.cache[path]
  delete require.cache[path]
  const proto = MainClient.prototype as any
  const original = proto.getServerTime
  proto.getServerTime = () => new Promise(() => undefined)
  try {
    return require(path).default
  } finally {
    proto.getServerTime = original
    if (cached) {
      require.cache[path] = cached
    } else {
      delete require.cache[path]
    }
  }
}

type Limiter = {
  /** One request that uses the window up, or many small ones. */
  fill: () => Promise<unknown> | unknown
  ask: () => Promise<number> | number
  usage?: () => number
}

const repeat = async (n: number, f: () => unknown) => {
  for (let i = 0; i < n; i++) await f()
}

const usageOf = (limit: any, type: string) => () =>
  limit.getUsage().find((u: any) => u.type === type).value as number

const cases: {
  name: string
  frame: number
  /** Where in the window it fills up. */
  at: number
  make: () => Limiter
}[] = [
  {
    name: 'hyperliquid weight',
    frame: MINUTE,
    at: 38_734,
    make: () => {
      const l = load('hyperliquid')
      return {
        fill: () => l.addWeight(1000),
        ask: () => l.addWeight(1),
        usage: usageOf(l, 'weight'),
      }
    },
  },
  ...(
    [
      ['spot weight', 'addWeight', 3750, 'weight'],
      ['usdm weight', 'addWeightUsdm', 1666, 'usdmWeight'],
      ['coinm weight', 'addWeightCoinm', 1666, 'coinmWeight'],
      ['us weight', 'addWeightUS', 4500, 'weightUS'],
    ] as const
  ).map(([label, method, full, usage]) => ({
    name: `binance ${label}`,
    frame: MINUTE,
    at: 38_734,
    make: () => {
      const l = load('binance')
      return {
        fill: () => l[method](full, true),
        ask: () => l[method](1, true),
        usage: usageOf(l, usage),
      }
    },
  })),
  {
    name: 'binance raw requests',
    frame: MINUTE,
    at: 38_734,
    make: () => {
      const l = load('binance')
      return {
        fill: () => repeat(1800, () => l.addWeight(0, true)),
        ask: () => l.addWeight(0, true),
      }
    },
  },
  ...(
    [
      ['spot', 'addOrder', 80, 11_000],
      ['usdm', 'addOrderUsdm', 250, 10_000],
      ['coinm', 'addOrderCoinm', 1000, MINUTE],
      ['us', 'addOrderUS', 80, 11_000],
    ] as const
  ).map(([label, method, full, frame]) => ({
    name: `binance ${label} orders per key`,
    frame,
    at: 4_321,
    make: () => {
      const l = load('binance')
      return {
        fill: () => repeat(full, () => l[method]('key')),
        ask: () => l[method]('key'),
      }
    },
  })),
  {
    name: 'bitget requests',
    frame: MINUTE,
    at: 38_734,
    make: () => {
      const l = load('bitget').getInstance()
      return {
        fill: () => repeat(5000, () => l.addLimit()),
        ask: () => l.addLimit(),
      }
    },
  },
  ...(
    [
      ['private', 'privateMethod', 10],
      ['public', 'publicMethod', 30],
    ] as const
  ).map(([label, method, full]) => ({
    name: `coinbase ${label}`,
    frame: 1000,
    at: 321,
    make: () => {
      const l = load('coinbase')
      return {
        fill: () => repeat(full, () => l[method]()),
        ask: () => l[method](),
        usage: usageOf(l, label),
      }
    },
  })),
]

describe('rate limiter window boundary (spec 083)', () => {
  const setNow = (t: number) => mock.timers.setTime(t)

  beforeEach(() => mock.timers.enable({ apis: ['Date'], now: EPOCH }))
  afterEach(() => mock.timers.reset())

  for (const c of cases) {
    describe(c.name, () => {
      it('§1.1 waking exactly on the returned wait is served, with no second wait', async () => {
        const l = c.make()
        setNow(EPOCH + c.at)
        await l.fill()
        const wait = await l.ask()
        assert.equal(wait, c.frame - c.at)
        setNow(EPOCH + c.at + wait)
        assert.equal(await l.ask(), 0)
      })

      it('§1.2 a full window still refuses 1 ms before it ends', async () => {
        const l = c.make()
        setNow(EPOCH + c.at)
        await l.fill()
        setNow(EPOCH + c.frame - 1)
        assert.equal(await l.ask(), 1)
      })

      it('§1.3 the new window allows no more than the old one', async () => {
        const l = c.make()
        setNow(EPOCH + c.at)
        await l.fill()
        setNow(EPOCH + c.frame)
        await l.fill()
        assert.equal(await l.ask(), c.frame)
      })

      if (c.make().usage) {
        it('§1.4 usage is reported as zero from the instant the window ends', async () => {
          const l = c.make()
          setNow(EPOCH + c.at)
          await l.fill()
          setNow(EPOCH + c.frame - 1)
          assert.ok(l.usage!() > 0.99)
          setNow(EPOCH + c.frame)
          assert.equal(l.usage!(), 0)
        })
      }
    })
  }

  it('§1.5 binance reads still stop at 85% of the budget orders may use', async () => {
    const l = load('binance')
    setNow(EPOCH + MINUTE)
    assert.equal(await l.addWeight(3187), 0)
    assert.ok((await l.addWeight(1)) > 0)
    assert.equal(await l.addWeight(1, true), 0)
  })
})
