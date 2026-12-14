/**
 * How the adapter answers each Aster refusal.
 *
 * Aster speaks Binance-futures error codes and, for most of them, Binance's
 * exact wording (`Margin is insufficient.`, `Limit price can't be higher
 * than …`, `Order does not exist.`, `Precision is over the maximum …`,
 * `Order's notional must be no smaller than …`). main-app classifies a
 * refusal by its TEXT, not by venue, so passing those through verbatim is
 * what puts them on the recovery paths that already exist: the not-enough-
 * balance backoff, the out-of-band price hold, the unknown-order ladder, the
 * min-notional handling. Rewording them would take them OFF those paths.
 *
 * Only the refusals that have no Binance twin are rewritten, and each new
 * text keeps the venue's words in brackets and carries the phrase the
 * platform's existing class already matches:
 *
 * - `-1000 No agent found` → auth failure. The agent (API wallet) is not
 *   approved for this account, was removed, or expired. Account-wide; only
 *   the user can fix it. Carries `Invalid API-key` (authGuard signature).
 * - `-5025 Cannot found builder config.` / `-5026 Fee rate bigger than builder
 *   maxFeeRate config.` → builder fee not approved / revoked / capped below us.
 *   Carries `builder fee has not been approved` (authGuard signature, the
 *   same one Hyperliquid's revoked approval uses).
 * - `-5050 This function can only be used after deposit` → "deposit first".
 * - `-4168` isolated margin under Multi-Assets mode → a clear instruction;
 *   never retried.
 *
 * `-1000` is overloaded (F17): `Nonce used` is the same code and is RETRYABLE
 * (sign again, fresh nonce). Classified by message, never by code alone.
 */

export type AsterRefusal = {
  /** The reason returned to callers. */
  reason: string
  /** Retry the same call (a fresh signature/nonce is made per attempt). */
  retry: boolean
  /** Wait before retrying, ms. */
  waitMs?: number
}

export const ASTER_NO_AGENT_REASON =
  'Invalid API-key: the Aster API wallet is not approved for this account, was removed, or has expired. Approve it again from your Aster connection in Gainium (No agent found)'

export const ASTER_BUILDER_NOT_APPROVED_REASON =
  'Aster builder fee has not been approved for Gainium on this account (approval missing, revoked, or below the fee). Approve it again from your Aster connection in Gainium'

export const ASTER_DEPOSIT_FIRST_REASON =
  'Deposit to Aster first: Aster refuses trading and account calls until the main wallet has made a deposit (This function can only be used after deposit)'

export const ASTER_MULTI_ASSETS_ISOLATED_REASON =
  'Isolated margin is not available while Multi-Assets mode is on for this Aster account. Use cross margin for this bot, or turn Multi-Assets mode off on Aster (Unable to adjust to isolated-margin mode under the Multi-Assets mode.)'

/** Codes that are transient on their own. */
const RETRY_CODES = new Map<number, number>([
  [-1001, 2_000], // internal error / disconnected
  [-1003, 10_000], // too many requests
  [-1006, 2_000], // unexpected response
  [-1007, 2_000], // timeout waiting for the backend
  [-1015, 11_000], // too many new orders
  [-1021, 0], // timestamp outside the window
  [429, 10_000],
  [418, 30_000],
  [500, 2_000],
  [502, 2_000],
  [503, 2_000],
  [504, 2_000],
])

export const describeAsterRefusal = (
  code: number,
  msg: string,
  httpStatus = 400,
): AsterRefusal => {
  const m = `${msg ?? ''}`
  const lower = m.toLowerCase()
  if (code === -1000) {
    if (lower.includes('nonce')) {
      return { reason: m, retry: true, waitMs: 0 }
    }
    if (lower.includes('no agent found')) {
      return { reason: ASTER_NO_AGENT_REASON, retry: false }
    }
    return { reason: m, retry: false }
  }
  // -5025 no approval for this builder; -5026 approval below our fee rate
  // ("Fee rate bigger than builder maxFeeRate config."). Same remedy.
  if (code === -5025 || code === -5026) {
    return {
      reason: `${ASTER_BUILDER_NOT_APPROVED_REASON} (${m})`,
      retry: false,
    }
  }
  if (code === -5050) {
    return { reason: ASTER_DEPOSIT_FIRST_REASON, retry: false }
  }
  if (code === -4168) {
    return { reason: ASTER_MULTI_ASSETS_ISOLATED_REASON, retry: false }
  }
  // Transport failure (code 0) and 5xx without a venue body are transient.
  if (code === 0 || (httpStatus >= 500 && code === httpStatus)) {
    return { reason: m, retry: true, waitMs: 5_000 }
  }
  if (RETRY_CODES.has(code)) {
    return { reason: m, retry: true, waitMs: RETRY_CODES.get(code) }
  }
  return { reason: m, retry: false }
}

/**
 * Is this a refusal after which a placement may or may not have reached the
 * book? Before re-sending an order after one of these, look it up first.
 */
export const isAmbiguousForPlacement = (code: number, httpStatus: number) =>
  code === 0 ||
  code === -1001 ||
  code === -1006 ||
  code === -1007 ||
  httpStatus >= 500
