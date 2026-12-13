import type { AccountLogEntry } from '../../types'

/**
 * Kraken Futures account log (`api/history/v3/account-log`) — what the venue
 * actually booked per fill, liquidation, funding or transfer. Read-only.
 */

/** One entry as the venue sends it (the fields this read uses). */
export type KrakenAccountLogRaw = {
  id: number
  date: string
  info: string
  asset: string
  contract?: string | null
  execution?: string | null
  fee?: number | null
  realized_pnl?: number | null
  realized_funding?: number | null
  trade_price?: number | null
  mark_price?: number | null
  liquidation_fee?: number | null
  old_balance?: number | null
  new_balance?: number | null
  margin_account?: string | null
  booking_uid?: string | null
}

export const KRAKEN_ACCOUNT_LOG_DEFAULT_COUNT = 100
export const KRAKEN_ACCOUNT_LOG_MAX_COUNT = 500

/** `count` as the venue is asked for it: default 100, clamped to 1..500. */
export function krakenAccountLogCount(count?: number): number {
  const n = Math.floor(Number(count))
  if (!Number.isFinite(n) || n <= 0) {
    return count === undefined || count === null
      ? KRAKEN_ACCOUNT_LOG_DEFAULT_COUNT
      : 1
  }
  return Math.min(n, KRAKEN_ACCOUNT_LOG_MAX_COUNT)
}

const orNull = <T>(v: T | null | undefined): T | null =>
  v === undefined || v === null ? null : v

const numOrNull = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null

/**
 * The venue entry, renamed, nothing recomputed. The venue reports no quantity
 * on an account-log entry and none is invented here; `accountUid` is not part
 * of an entry and never surfaces.
 */
export function krakenAccountLogRow(e: KrakenAccountLogRaw): AccountLogEntry {
  const ts = Date.parse(e.date)
  return {
    id: e.id,
    date: e.date,
    timestamp: Number.isFinite(ts) ? ts : null,
    info: e.info,
    asset: e.asset,
    contract: orNull(e.contract),
    execution: orNull(e.execution),
    fee: numOrNull(e.fee),
    realizedPnl: numOrNull(e.realized_pnl),
    realizedFunding: numOrNull(e.realized_funding),
    tradePrice: numOrNull(e.trade_price),
    markPrice: numOrNull(e.mark_price),
    liquidationFee: numOrNull(e.liquidation_fee),
    oldBalance: numOrNull(e.old_balance),
    newBalance: numOrNull(e.new_balance),
    marginAccount: orNull(e.margin_account),
    bookingUid: orNull(e.booking_uid),
  }
}
