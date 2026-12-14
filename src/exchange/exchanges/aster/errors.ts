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
 * - `-4015 Client order id is not valid.` is BOTH a malformed id and a
 *   duplicate one (F17). `openOrder` tells them apart by length (≤ 36 means
 *   the id is taken), looks a taken id up, and otherwise answers with
 *   `ASTER_DUPLICATE_CLIENT_ID_REASON`, never the venue's words.
 * - no answer, 5xx, `-1001`/`-1006`/`-1007` → `ASTER_AMBIGUOUS_PREFIX`: the
 *   request may have been executed.
 * - 429 / `-1003` / 418 → the shared limiter is blocked (`backoffMs`); 418 is
 *   never retried.
 *
 * `-1000` is overloaded (F17): `Nonce used` is the same code and is RETRYABLE
 * (sign again, fresh nonce). Classified by message, never by code alone.
 *
 * Spot (`market = 'spot'`) speaks Binance SPOT codes and texts, passed
 * through verbatim for the same reason. Seen live on testnet: `-2018 Balance
 * is insufficient or potential overflow.`, `-1111 Precision is over the
 * maximum …`, `-5060 The limit order price does not meet the PERCENT_PRICE
 * filter limit.`, `-5085 Total order value should be less than 300000 USDT`
 * (max order value: an order-size refusal, NOT a balance one; the venue
 * checks it before the balance), `-2013 Order does not exist.`, `-1130` for
 * a builder sent without `feeRate`. `-5137` (fee above the approved cap) is
 * the builder class above; `-5076` (below the minimum value) gets the
 * min-notional wording. Two spot-only rewrites:
 *
 * - `-2015 Invalid API-key, IP, or permissions for action` → the agent has
 *   no spot permission (`canSpotTrade:false`); reconnect.
 * - builder refusals, matched by text (spot words them, no own code).
 */

export type AsterRefusal = {
  /** The reason returned to callers. */
  reason: string
  /** Retry the same call (a fresh signature/nonce is made per attempt). */
  retry: boolean
  /** Wait before retrying, ms. */
  waitMs?: number
  /**
   * Rate-limit answer (429 / -1003 / 418): block the shared limiter for this
   * long, so every call in the process waits, not just this one.
   */
  backoffMs?: number
  /** The request may have been executed (no answer, 5xx, backend timeout). */
  ambiguous?: boolean
}

export const ASTER_NO_AGENT_REASON =
  'Invalid API-key: the Aster API wallet is not approved for this account, was removed, or has expired. Approve it again from your Aster connection in Gainium (No agent found)'

export const ASTER_BUILDER_NOT_APPROVED_REASON =
  'Aster builder fee has not been approved for Gainium on this account (approval missing, revoked, or below the fee). Approve it again from your Aster connection in Gainium'

/**
 * Spot refusal of an agent that was approved without `canSpotTrade`. Aster
 * lets such an agent READ the spot account (and open a listenKey), but every
 * spot order or cancel answers `-2015 Invalid API-key, IP, or permissions for
 * action` (401). Keeps `Invalid API-key` (the auth-guard signature) and says
 * what fixes it.
 */
export const ASTER_SPOT_NOT_PERMITTED_REASON =
  'Invalid API-key: this Aster API wallet cannot trade spot. Reconnect Aster in Gainium to approve an API wallet with spot trading (Invalid API-key, IP, or permissions for action)'

/**
 * Spot builder refusals are worded, not numbered like the futures `-5025` /
 * `-5026` ("Builder not found", "Fee rate exceeds user's authorization").
 */
const SPOT_BUILDER_REFUSAL =
  /builder not found|cannot found builder|fee rate exceeds|bigger than builder/i

/**
 * The builder wallet itself is short of ASTER (`-1000 Builder address:…
 * ASTER balance less than 100`, live on spot). It says "balance", which
 * main-app reads as the USER's insufficient balance; it is ours, so it goes
 * to the builder class on both markets before any balance wording can leak.
 */
const BUILDER_BALANCE_REFUSAL = /builder\b.*\bbalance less than/i

/**
 * Spot's min-order-value refusal (`-5076 Total order value should be more
 * than 5 USDT`) names no filter. main-app reads a min-notional refusal by the
 * word NOTIONAL (Binance's filter name), so the reason carries it and keeps
 * the venue's words in brackets.
 */
/**
 * Bracketed note for the builder-wallet-unfunded refusal. Deliberately
 * without the word "balance" (main-app would read it as the user's).
 */
export const ASTER_BUILDER_UNFUNDED_NOTE =
  'the Gainium builder wallet is not ready on Aster'

export const ASTER_MIN_NOTIONAL_PREFIX =
  'Order value is below the MIN_NOTIONAL minimum'

export const ASTER_DEPOSIT_FIRST_REASON =
  'Deposit to Aster first: Aster refuses trading and account calls until the main wallet has made a deposit (This function can only be used after deposit)'

export const ASTER_MULTI_ASSETS_ISOLATED_REASON =
  'Isolated margin is not available while Multi-Assets mode is on for this Aster account. Use cross margin for this bot, or turn Multi-Assets mode off on Aster (Unable to adjust to isolated-margin mode under the Multi-Assets mode.)'

/**
 * Prefix of every reason whose request may have been executed. Its words are
 * on main-app's list of "outcome unknown" markers (`timeout`, `server
 * error`), so a placement that ends here is looked up before it is written
 * off, never re-sent blind under a new id.
 */
export const ASTER_AMBIGUOUS_PREFIX =
  'Aster request timeout or server error, outcome unknown'

/**
 * Reason for a duplicate client order id. Aster's own text for it (`-4015
 * Client order id is not valid.`) is the same as for a malformed id, and
 * main-app reads that text as a FORMAT refusal: it writes the order off and
 * re-sends under a new id while the original stays live. "Duplicate
 * clientOrderId" is the phrase main-app reads as "the venue already has it"
 * (then it looks the order up and adopts it).
 */
export const ASTER_DUPLICATE_CLIENT_ID_REASON =
  'Duplicate clientOrderId: Aster already has an order under this id'

/** Aster's longest accepted client order id (F17). */
export const ASTER_MAX_CLIENT_ID_LENGTH = 36

/** Default backoff after a rate-limit answer with no Retry-After. */
export const ASTER_RATE_LIMIT_BACKOFF_MS = 10_000
/** Default backoff after a 418 (IP ban) with no Retry-After / ban time. */
export const ASTER_BAN_BACKOFF_MS = 120_000

/** Codes after which the request may have been executed. */
const AMBIGUOUS_CODES = new Set([-1001, -1006, -1007])

/** Codes that are transient on their own (wait before retrying, ms). */
const RETRY_CODES = new Map<number, number>([
  [-1015, 11_000], // too many new orders
  [-1021, 0], // timestamp outside the window
])

/** `-1003 … IP banned until 1797260460600.` → ms from now. */
const bannedUntil = (msg: string, now = Date.now()) => {
  const t = msg.match(/until\s+(\d{13})/i)?.[1]
  return t ? Math.max(0, +t - now) : undefined
}

export const describeAsterRefusal = (
  code: number,
  msg: string,
  httpStatus = 400,
  retryAfterMs?: number,
  market: 'futures' | 'spot' = 'futures',
): AsterRefusal => {
  const m = `${msg ?? ''}`
  const lower = m.toLowerCase()
  if (BUILDER_BALANCE_REFUSAL.test(m)) {
    return {
      reason: `${ASTER_BUILDER_NOT_APPROVED_REASON} (${ASTER_BUILDER_UNFUNDED_NOTE})`,
      retry: false,
    }
  }
  if (market === 'spot') {
    if (code === -2015) {
      return { reason: ASTER_SPOT_NOT_PERMITTED_REASON, retry: false }
    }
    if (SPOT_BUILDER_REFUSAL.test(m)) {
      return {
        reason: `${ASTER_BUILDER_NOT_APPROVED_REASON} (${m})`,
        retry: false,
      }
    }
  }
  // 418: the IP is banned. Never retried (each attempt extends the ban); the
  // whole process backs off.
  if (code === 418 || httpStatus === 418) {
    return {
      reason: m,
      retry: false,
      backoffMs: retryAfterMs ?? bannedUntil(m) ?? ASTER_BAN_BACKOFF_MS,
    }
  }
  if (code === 429 || code === -1003 || httpStatus === 429) {
    const backoffMs =
      retryAfterMs ?? bannedUntil(m) ?? ASTER_RATE_LIMIT_BACKOFF_MS
    return { reason: m, retry: true, waitMs: backoffMs, backoffMs }
  }
  if (code === -1000) {
    if (lower.includes('nonce')) {
      return { reason: m, retry: true, waitMs: 0 }
    }
    if (lower.includes('no agent found')) {
      return { reason: ASTER_NO_AGENT_REASON, retry: false }
    }
    return { reason: m, retry: false }
  }
  // -5025 no approval for this builder; -5026 (futures) / -5137 (spot, the
  // only market it was seen on) approval below our fee rate ("Fee rate
  // bigger than builder maxFeeRate config."). Same remedy.
  if (
    code === -5025 ||
    code === -5026 ||
    (code === -5137 && market === 'spot')
  ) {
    return {
      reason: `${ASTER_BUILDER_NOT_APPROVED_REASON} (${m})`,
      retry: false,
    }
  }
  if (code === -5050) {
    return { reason: ASTER_DEPOSIT_FIRST_REASON, retry: false }
  }
  // Spot min order value ("Total order value should be more than 5 USDT").
  if (code === -5076 && market === 'spot') {
    return { reason: `${ASTER_MIN_NOTIONAL_PREFIX} (${m})`, retry: false }
  }
  if (code === -4168) {
    return { reason: ASTER_MULTI_ASSETS_ISOLATED_REASON, retry: false }
  }
  // No answer, a 5xx, or a backend timeout: transient, and the request may
  // have been executed.
  if (isAmbiguousForPlacement(code, httpStatus)) {
    return {
      reason: `${ASTER_AMBIGUOUS_PREFIX} (${m})`,
      retry: true,
      waitMs: 2_000,
      ambiguous: true,
    }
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
export function isAmbiguousForPlacement(code: number, httpStatus: number) {
  return code === 0 || AMBIGUOUS_CODES.has(code) || httpStatus >= 500
}
