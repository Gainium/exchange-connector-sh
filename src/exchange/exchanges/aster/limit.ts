/**
 * Rate limits for Aster futures, from mainnet `exchangeInfo.rateLimits`
 * (spec 431 F16):
 *
 *   REQUEST_WEIGHT  2400 / 1 min   per IP
 *   ORDERS          1200 / 1 min   per account
 *   ORDERS           300 / 10 s    per account
 *
 * Testnet publishes `-2` (unlimited) for the first two, so these are the
 * mainnet numbers on purpose. We budget a share of each (`SHARE`) so a
 * burst from another caller on the same IP, or a weight we under-counted,
 * does not tip us into a 429 / IP ban.
 *
 * The order windows are per ACCOUNT on Aster but counted per process here,
 * like the other venues' limiters; the balancer spreads accounts across
 * processes, and the publish below lets it route away from a busy one.
 */
const SHARE = 0.8

export const ASTER_WEIGHT_PER_MINUTE = 2400
export const ASTER_ORDERS_PER_MINUTE = 1200
export const ASTER_ORDERS_PER_10S = 300

type Window = { frame: number; max: number; used: number; start: number }

/** Published per-host limits: request weight / 1 min, orders / 1 min, orders / 10 s. */
export type AsterLimits = {
  weightPerMinute: number
  ordersPerMinute: number
  ordersPer10s: number
}

/** What the adapter needs from a limiter (one per Aster REST host). */
export type AsterLimiter = {
  reserve: (weight: number, orders?: number, now?: number) => number
  getUsage: (now?: number) => { type: string; value: number }[]
  reset: () => void
  penalize: (ms: number, now?: number) => void
}

/**
 * A limiter for one Aster REST host. Futures (`fapi`) and spot (`sapi`) are
 * separate hosts with their own published limits, so each gets its own
 * windows; a 429 on one does not stall the other.
 */
export const createAsterLimiter = (limits: AsterLimits): AsterLimiter => {
  const windows: Record<'weight' | 'orders1m' | 'orders10s', Window> = {
    weight: {
      frame: 60_000,
      max: limits.weightPerMinute * SHARE,
      used: 0,
      start: 0,
    },
    orders1m: {
      frame: 60_000,
      max: limits.ordersPerMinute * SHARE,
      used: 0,
      start: 0,
    },
    orders10s: {
      frame: 10_000,
      max: limits.ordersPer10s * SHARE,
      used: 0,
      start: 0,
    },
  }

  /**
   * Set when Aster answers 429 / -1003 / 418: until then every call in this
   * process waits, and the published weight usage reads full so the balancer
   * routes Aster traffic to another connector.
   */
  let blockedUntil = 0

  /** Block the limiter for `ms` (extends, never shortens, a current block). */
  const penalize = (ms: number, now = Date.now()) => {
    blockedUntil = Math.max(blockedUntil, now + Math.max(0, ms))
  }

  const roll = (w: Window, now: number) => {
    if (now - w.start >= w.frame) {
      w.start = now - (now % w.frame)
      w.used = 0
    }
  }

  /** ms until `w` has room for `n` more, 0 if it has room now. */
  const waitFor = (w: Window, n: number, now: number) =>
    w.used + n > w.max ? w.frame - (now - w.start) + 1 : 0

  /**
   * Reserve `weight` (and `orders`, for a call that places/cancels an order).
   * Returns 0 when reserved, or how long to wait before asking again (nothing
   * is reserved in that case).
   */
  const reserve = (weight: number, orders = 0, now = Date.now()): number => {
    if (blockedUntil > now) {
      return blockedUntil - now
    }
    roll(windows.weight, now)
    roll(windows.orders1m, now)
    roll(windows.orders10s, now)
    const wait = Math.max(
      waitFor(windows.weight, weight, now),
      orders ? waitFor(windows.orders1m, orders, now) : 0,
      orders ? waitFor(windows.orders10s, orders, now) : 0,
    )
    if (wait > 0) {
      return wait
    }
    windows.weight.used += weight
    windows.orders1m.used += orders
    windows.orders10s.used += orders
    return 0
  }

  /** Usage ratios for the `exchangeLimits` contract (balancer routing). */
  const getUsage = (now = Date.now()) => {
    const ratio = (w: Window) => (now - w.start >= w.frame ? 0 : w.used / w.max)
    return [
      {
        type: 'weight',
        value: blockedUntil > now ? 1 : ratio(windows.weight),
      },
      {
        type: 'orders',
        value: Math.max(ratio(windows.orders1m), ratio(windows.orders10s)),
      },
    ]
  }

  /** Test hook. */
  const reset = () => {
    blockedUntil = 0
    for (const w of Object.values(windows)) {
      w.used = 0
      w.start = 0
    }
  }

  return { reserve, getUsage, reset, penalize }
}

/**
 * Spot (`sapi`) limits, from mainnet `GET /api/v3/exchangeInfo.rateLimits`
 * (2026-12-14, the same on testnet): REQUEST_WEIGHT 6000 / 1 min, ORDERS
 * 6000 / 1 min and 1000 / 10 s.
 */
export const ASTER_SPOT_WEIGHT_PER_MINUTE = 6000
export const ASTER_SPOT_ORDERS_PER_MINUTE = 6000
export const ASTER_SPOT_ORDERS_PER_10S = 1000

/** The futures (`fapi`) limiter. */
const futuresLimiter = createAsterLimiter({
  weightPerMinute: ASTER_WEIGHT_PER_MINUTE,
  ordersPerMinute: ASTER_ORDERS_PER_MINUTE,
  ordersPer10s: ASTER_ORDERS_PER_10S,
})

/** The spot (`sapi`) limiter. */
export const asterSpotLimit = createAsterLimiter({
  weightPerMinute: ASTER_SPOT_WEIGHT_PER_MINUTE,
  ordersPerMinute: ASTER_SPOT_ORDERS_PER_MINUTE,
  ordersPer10s: ASTER_SPOT_ORDERS_PER_10S,
})

export default futuresLimiter
