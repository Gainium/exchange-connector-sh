/**
 * What a Bybit unified account lets a USDT/USDC balance commit to a new order.
 * Spec `specs/052.bybit-unified-free-ignores-account-available.md`.
 *
 * The venue checks a new order's initial margin against the account-level
 * `totalAvailableBalance` (USD, net of open positions' unrealized loss and of
 * all position and order margin). The per-coin `walletBalance - margin` does
 * not net the loss out, and is the whole wallet when the per-coin margin
 * fields come back empty.
 *
 * Returns the cap in coin units, or `NaN` when it does not apply: a
 * non-UNIFIED account, a coin other than USDT/USDC (capping collateral like
 * BTC could block a spot sell the venue accepts), or no usable figure.
 */
export const unifiedSpendableCap = (
  account: { accountType?: string; totalAvailableBalance?: string },
  coin: { coin: string; equity?: string; usdValue?: string },
): number => {
  if (account.accountType !== 'UNIFIED') return NaN
  if (coin.coin !== 'USDT' && coin.coin !== 'USDC') return NaN
  const pool = parseFloat(`${account.totalAvailableBalance ?? ''}`)
  if (!Number.isFinite(pool)) return NaN
  const equity = parseFloat(`${coin.equity ?? ''}`)
  const usd = parseFloat(`${coin.usdValue ?? ''}`)
  const price = equity > 0 && usd > 0 ? usd / equity : 1
  return Math.max(pool, 0) / price
}

/**
 * What a Bybit unified account can still commit to linear contracts, in USD
 * (spec `specs/079.bybit-cross-margin-collateral-funds-linear.md`).
 *
 * In cross margin every coin the user has on as collateral backs every linear
 * contract, so an account holding BTC and no USDT still opens a USDT
 * perpetual. `totalAvailableBalance` is the venue's own figure: after the
 * collateral haircut and net of position and order margin.
 *
 * `null` (keep the per-coin rule) unless the account is unified AND in cross
 * margin: isolated margin needs the exact settlement coin, a classic account
 * has a separate contract wallet.
 */
export const pooledMarginFromBybit = (
  info: { marginMode?: string; unifiedMarginStatus?: number } | undefined,
  account: { accountType?: string; totalAvailableBalance?: string } | undefined,
): number | null => {
  if (info?.marginMode !== 'REGULAR_MARGIN') return null
  if (!((info.unifiedMarginStatus ?? 0) > 1)) return null
  if (account?.accountType !== 'UNIFIED') return null
  const available = parseFloat(`${account.totalAvailableBalance ?? ''}`)
  return Number.isFinite(available) ? Math.max(0, available) : null
}
