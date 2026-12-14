process.env.NODE_ENV = 'testing'

/**
 * Aster nonces must be unique per agent across connector PROCESSES (spec 431
 * F11/F20: 3 processes × 10 concurrent calls with per-process counters lost
 * 21/30 to `-1000 Nonce used`).
 *
 * Each "process" below is its own nonce source with its own clock, sharing
 * only the store — which is exactly what separate connector processes share.
 * The store stand-in runs the same max(stored+1, now) step the Lua script
 * runs, atomically (one JS turn), with random latency around it so calls
 * interleave. A second block runs the real script against a real Redis when
 * one is reachable (the local stack's), and is skipped otherwise.
 */
import { describe, it, before, after } from 'mocha'
import assert from 'node:assert/strict'
import Redis from 'ioredis'
import {
  asterNonceKey,
  localNonce,
  makeAsterNonce,
  NonceStore,
  nowMicros,
} from './nonce'

const AGENT = '0x2c7536E3605D9C16a7a3D7b1898e529396a65c23'
const jitter = () => new Promise((r) => setTimeout(r, Math.random() * 3))

/** Atomic in-memory stand-in for the Lua script. */
const memoryStore = (): NonceStore & { data: Map<string, number> } => {
  const data = new Map<string, number>()
  return {
    data,
    async eval(_script, _n, key: string, now: string) {
      await jitter()
      const cur = data.get(key) ?? 0
      const next = Math.max(cur + 1, Number(now))
      data.set(key, next)
      await jitter()
      return `${next}`
    },
  }
}

/** N processes × M concurrent calls, all at once. */
const storm = async (
  sources: ((s: string) => Promise<number>)[],
  perProcess: number,
) =>
  (
    await Promise.all(
      sources.flatMap((next) =>
        Array.from({ length: perProcess }, () => next(AGENT)),
      ),
    )
  ).flat()

describe('aster nonce: shared counter', () => {
  it('6 processes × 50 concurrent calls on one agent never repeat a nonce', async () => {
    const store = memoryStore()
    // Every process reads the SAME microsecond — the worst case.
    const frozen = nowMicros()
    const procs = Array.from({ length: 6 }, () =>
      makeAsterNonce(
        () => store,
        () => frozen,
      ),
    )
    const got = await storm(procs, 50)
    assert.equal(got.length, 300)
    assert.equal(new Set(got).size, 300)
    // Never behind "now" and only as far ahead as the number of calls (µs),
    // so far inside Aster's ±60 s window.
    assert.ok(Math.min(...got) >= frozen)
    assert.ok(Math.max(...got) - frozen < 300)
  })

  it('stays unique with skewed process clocks (±2 s)', async () => {
    const store = memoryStore()
    const base = nowMicros()
    const procs = [-2e6, -1e6, 0, 1e6, 2e6, 0].map((skew) =>
      makeAsterNonce(
        () => store,
        () => base + skew,
      ),
    )
    const got = await storm(procs, 40)
    assert.equal(new Set(got).size, got.length)
  })

  it('the per-process counter alone does collide across processes (why Redis)', () => {
    // Two processes, same microsecond, each with a private counter: what the
    // Hyperliquid-style in-process nonce would do here.
    const t = nowMicros() + 10_000_000
    const a = new Map<string, number>()
    const b = new Map<string, number>()
    const own = (m: Map<string, number>) => {
      const prev = m.get(AGENT) ?? 0
      const next = t > prev ? t : prev + 1
      m.set(AGENT, next)
      return next
    }
    assert.equal(own(a), own(b))
  })

  it('falls back to a monotonic per-process nonce when the store fails', async () => {
    const broken: NonceStore = {
      eval: async () => {
        throw new Error('ECONNREFUSED')
      },
    }
    const next = makeAsterNonce(() => broken)
    const got = await Promise.all(
      Array.from({ length: 100 }, () => next(AGENT)),
    )
    assert.equal(new Set(got).size, 100)
    assert.ok(Math.abs(Math.min(...got) - nowMicros()) < 60e6)
  })

  it('never goes backwards after a fallback', async () => {
    const store = memoryStore()
    const next = makeAsterNonce(() => store)
    const a = await next(AGENT)
    const b = localNonce(AGENT)
    assert.ok(b > a)
  })
})

describe('aster nonce: real Redis (skipped when none is reachable)', function () {
  let redis: Redis | null = null
  before(async function () {
    const r = new Redis({
      host: process.env.REDIS_HOST ?? 'localhost',
      port: Number(process.env.REDIS_PORT ?? '6379'),
      password: process.env.REDIS_PASSWORD,
      lazyConnect: true,
      maxRetriesPerRequest: 0,
      enableOfflineQueue: false,
      retryStrategy: () => null,
    })
    r.on('error', () => undefined)
    try {
      await r.connect()
      await r.ping()
      redis = r
    } catch {
      r.disconnect()
      this.skip()
    }
  })
  after(async () => {
    if (redis) {
      await redis.del(asterNonceKey(AGENT))
      redis.disconnect()
    }
  })

  it('6 processes × 50 concurrent calls: 300 unique nonces from the Lua script', async () => {
    await redis.del(asterNonceKey(AGENT))
    const frozen = nowMicros()
    const procs = Array.from({ length: 6 }, () =>
      makeAsterNonce(
        () => redis as unknown as NonceStore,
        () => frozen,
      ),
    )
    const got = await storm(procs, 50)
    assert.equal(new Set(got).size, 300)
    assert.ok(Math.min(...got) >= frozen)
    assert.ok(Math.max(...got) - frozen < 300)
    const ttl = await redis.ttl(asterNonceKey(AGENT))
    assert.ok(ttl > 0 && ttl <= 300)
  })
})
