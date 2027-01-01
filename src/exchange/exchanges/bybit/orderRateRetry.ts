/**
 * When an order refused for the account's order rate is sent again (spec 086).
 *
 * The venue limits orders per account per second, so a refused order may fit
 * again a fraction of a second later. A market close uses that; every other
 * order keeps the one-second wait and gets two more tries, because closes that
 * come back sooner take places it would have had.
 */

/** One attempt in `timeProfile.attempts` stands for this much waiting. */
export const ATTEMPT_MS = 1000
/** Tries an order that is not a market close gets on top of the usual ones. */
export const EXTRA_ORDER_TRIES = 2
const CLOSE_RETRY_MS = 250
const CLOSE_RETRY_SPREAD_MS = 50

export const isMarketClose = (order: {
  orderType: string
  reduceOnly?: boolean
}) => order.orderType === 'Market' && order.reduceOnly === true

/** The per-account order rate only. The per-IP limit has its own code. */
export const isOrderRateRefusal = (res: { retCode: number; retMsg: string }) =>
  res.retCode === 10006 ||
  `${res.retMsg}`.toLowerCase().indexOf('too many visits') !== -1

/** The spread keeps closes refused together from all coming back together. */
export const closeRetryDelay = () =>
  CLOSE_RETRY_MS + Math.floor(Math.random() * CLOSE_RETRY_SPREAD_MS)
