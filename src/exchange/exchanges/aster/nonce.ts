import { Logger } from '@nestjs/common'
import { getRedis } from '../../../utils/redis'

/**
 * Nonces for Aster signed calls: unique per AGENT across every connector
 * process.
 *
 * Aster remembers the last ~100 nonces per agent and accepts a nonce only
 * within ±60 s of its own clock (spec 431 F11). Two calls on one agent with
 * the same nonce: the second is refused `-1000 Nonce used`. P0 measured what
 * that means for us: 3 processes × 10 concurrent calls on one agent, each
 * process with its own counter, lost 21 of 30 (F20). The connector fleet runs
 * several processes and the balancer spreads one account's calls across them,
 * so an in-process counter (Hyperliquid's `nonce.ts`) is not enough here.
 *
 * The counter lives in Redis, which every connector process already shares:
 * one atomic script per call returns `max(stored + 1, now µs)` and stores it.
 * Because it never goes below "now", it stays inside Aster's ±60 s window;
 * because it never repeats, two processes cannot hand out the same value. The
 * key expires after a few idle minutes, and the next call simply re-seeds it
 * from the clock.
 *
 * If Redis cannot be reached the call does not fail: it falls back to a
 * per-process monotonic µs counter, logs once a minute, and leaves the rare
 * cross-process collision to the adapter's `Nonce used` retry (which signs
 * again with a fresh nonce).
 */

/** Atomic `max(stored + 1, now)`; returns it as a decimal string. */
const NEXT_NONCE_LUA = `
local cur = tonumber(redis.call('GET', KEYS[1]) or '0')
local now = tonumber(ARGV[1])
local nxt = cur + 1
if now > nxt then nxt = now end
local s = string.format('%.0f', nxt)
redis.call('SET', KEYS[1], s, 'EX', tonumber(ARGV[2]))
return s
`

const KEY_TTL_SECONDS = 300
const STORE_TIMEOUT_MS = 1000

export const asterNonceKey = (signer: string) =>
  `gainium:aster:nonce:${`${signer}`.toLowerCase()}`

/** The store a nonce source needs: one atomic script call. */
export type NonceStore = {
  eval: (
    script: string,
    numKeys: number,
    ...args: (string | number)[]
  ) => Promise<unknown>
}

export const nowMicros = () => Date.now() * 1000

/** Per-process fallback: strictly increasing µs, per signer. */
const localLast = new Map<string, number>()
export const localNonce = (signer: string, now = nowMicros()): number => {
  const k = `${signer}`.toLowerCase()
  const prev = localLast.get(k) ?? 0
  const next = now > prev ? now : prev + 1
  localLast.set(k, next)
  return next
}

let lastWarn = 0

/**
 * A nonce source over `store`. Exported so tests can run it over a real Redis
 * or a stand-in; production goes through {@link getAsterNonce}.
 */
export const makeAsterNonce =
  (getStore: () => NonceStore, clock: () => number = nowMicros) =>
  async (signer: string): Promise<number> => {
    const now = clock()
    let timer: NodeJS.Timeout | undefined
    try {
      // A Redis that is down makes ioredis queue and retry; never let a
      // signed call wait on that longer than this.
      const raw = await Promise.race([
        getStore().eval(
          NEXT_NONCE_LUA,
          1,
          asterNonceKey(signer),
          `${now}`,
          `${KEY_TTL_SECONDS}`,
        ),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('timed out')),
            STORE_TIMEOUT_MS,
          )
        }),
      ])
      clearTimeout(timer)
      const n = Number(raw)
      if (Number.isSafeInteger(n) && n > 0) {
        // Keep the local counter ahead too, so a later fallback cannot go back.
        localNonce(signer, n)
        return n
      }
      throw new Error(`bad nonce reply ${raw}`)
    } catch (e) {
      clearTimeout(timer)
      if (Date.now() - lastWarn > 60_000) {
        lastWarn = Date.now()
        Logger.warn(
          `Aster nonce: shared counter unavailable, using the per-process one (${
            (e as Error)?.message ?? e
          })`,
          'AsterNonce',
        )
      }
      return localNonce(signer, now)
    }
  }

export const getAsterNonce = makeAsterNonce(
  () => getRedis() as unknown as NonceStore,
)
