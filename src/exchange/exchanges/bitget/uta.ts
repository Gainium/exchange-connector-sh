import {
  AccountFill,
  CandleResponse,
  CommonOrder,
  ExchangeIntervals,
  FreeAsset,
  OrderStatusType,
  PositionInfo,
  PositionSide,
} from '../../types'
import { MONTH_STEP_MS, utcMonthStart } from '../../helpers/candleMonth'
import { normalizeOrderFees } from '../../helpers/orderFee'
import { keyFingerprint } from '../../../utils/keyFingerprint'

/**
 * Bitget runs two account systems side by side and an account is in exactly
 * one of them:
 *
 * - **Classic** — the v2 API (`/api/v2/spot/*`, `/api/v2/mix/*`).
 * - **Unified Trading Account (UTA)** — the v3 API (`/api/v3/*`). Every
 *   classic private endpoint refuses a unified account with
 *   "you are in unified account mode, and the classic account api is not
 *   supported at this time", and Reality stock tokens (rTokens, `RAAPLUSDT`)
 *   can only be traded from one.
 *
 * Public market data is account-independent, so exchange info, tickers and
 * candles stay on v2 for both. Only the private surface is chosen per key.
 */

export type BitgetAccountMode = 'classic' | 'uta'

const MODE_TTL_MS = 15 * 60 * 1000

const modeCache = new Map<string, { mode: BitgetAccountMode; at: number }>()

export const getCachedAccountMode = (
  key: string,
): BitgetAccountMode | undefined => {
  const hit = modeCache.get(keyFingerprint(key))
  if (!hit || Date.now() - hit.at > MODE_TTL_MS) {
    return undefined
  }
  return hit.mode
}

export const setCachedAccountMode = (key: string, mode: BitgetAccountMode) => {
  modeCache.set(keyFingerprint(key), { mode, at: Date.now() })
}

/** Test hook — the cache is process-wide. */
export const clearAccountModeCache = () => modeCache.clear()

/**
 * `GET /api/v3/account/settings` answers a unified account with its
 * `accountMode`. `hybrid` and `upgrading` are unified for API purposes;
 * `switching` is on its way back to classic.
 */
export const accountModeFromSettings = (
  data: unknown,
): BitgetAccountMode | undefined => {
  const mode = `${(data as { accountMode?: unknown })?.accountMode ?? ''}`
    .trim()
    .toLowerCase()
  if (mode === 'unified' || mode === 'hybrid' || mode === 'upgrading') {
    return 'uta'
  }
  if (mode === 'switching') {
    return 'classic'
  }
  return undefined
}

/**
 * USD a unified account can still commit to new positions, when its wallet is
 * pooled collateral — `null` when it is not (spec 028).
 *
 * In `multi_assets` mode every coin in the wallet margins every contract,
 * inverse ones included, so a USDT-only account can open DOGEUSD: the classic
 * rule "an inverse contract is margined in its own coin" no longer holds. The
 * pool is the account's effective equity (collateral after haircuts) less the
 * initial margin already required, both USD figures from
 * `GET /api/v3/account/assets`.
 *
 * An `isolated` account level margins each position on its own, and any
 * `assetMode` other than `multi_assets` is not documented as pooled: both
 * answer `null`, so callers keep the per-coin rule — today's behaviour.
 */
export const utaCollateralIsPooled = (settings: unknown): boolean => {
  const s = settings as { assetMode?: unknown; accountLevel?: unknown }
  const lower = (v: unknown) => `${v ?? ''}`.trim().toLowerCase()
  return (
    accountModeFromSettings(settings) === 'uta' &&
    lower(s?.assetMode) === 'multi_assets' &&
    lower(s?.accountLevel) !== 'isolated'
  )
}

export const pooledMarginFromUta = (
  settings: unknown,
  assets: unknown,
): number | null => {
  if (!utaCollateralIsPooled(settings)) {
    return null
  }
  const a = assets as { effEquity?: unknown; imr?: unknown }
  if (!Number.isFinite(parseFloat(`${a?.effEquity ?? ''}`))) {
    return null
  }
  return Math.max(0, num(a.effEquity) - num(a.imr))
}

/** The refusal every classic private endpoint gives a unified account. */
export const isUnifiedModeRefusal = (reason: unknown): boolean =>
  `${reason ?? ''}`.toLowerCase().includes('unified account mode')

/**
 * Refusals that belong to the API key or the account, not to the symbol asked
 * about: the same request for any other pair is refused the same way. Exact
 * phrases, not bare "does not exist" — `parameter <symbol> does not exist` is a
 * per-symbol answer and must stay one.
 */
const KEY_REFUSALS = [
  'invalid ip', // 40018: the calling IP is not on the key's allow-list
  'apikey does not exist', // 40037
  'invalid access_key', // 40006
  'apikey/password is incorrect', // 40012
  'sign signature error', // 40009: the secret does not belong to the key
  'incorrect permissions', // 40014
  'user status is abnormal', // the account is restricted on Bitget's side
]

export const isKeyRefusal = (reason: unknown): boolean => {
  const r = `${reason ?? ''}`.toLowerCase()
  return KEY_REFUSALS.some((s) => r.includes(s))
}

/**
 * What a user sees when a classic account picks a Reality token. Bitget's own
 * answer to that order is not specific enough to act on.
 */
export const REALITY_NEEDS_UTA =
  'Bitget Reality stock tokens can only be traded from a Bitget Unified Trading Account. Upgrade the account to Unified on Bitget to trade this pair.'

/**
 * Upgrading an account to Unified does not upgrade its API keys: v3 endpoints
 * answer a key without the unified scopes with "incorrect permissions, need
 * uta manage read or uta manage write permissions", which says nothing about
 * what to do. The key has to be edited on Bitget, not replaced.
 */
/**
 * A Reality token order that was accepted while its book had nobody on the
 * other side. Bitget keeps these tokens listed and their price moving around
 * the clock, but liquidity for many of them exists only around US market
 * hours, so such an order simply waits.
 */
export const realityNoLiquidityNotice = (symbol: string, side: string) =>
  `Bitget has no ${side === 'BUY' ? 'sellers' : 'buyers'} on ${symbol} right now, so this order will wait until there are. Liquidity for Bitget stock tokens is mostly available around US market hours.`

/**
 * Bitget keeps a Reality token listed, `online` and priced while its own
 * trading session is shut — weekends and US holidays for the tokens not on its
 * 24/7 list, and every token when Bitget suspends weekend trading. An order
 * then comes back as "current operation is not supported", with nothing to say
 * the market is closed. The wording keeps "market is closed" so it lands on the
 * existing Market closed error rule.
 */
export const realityMarketClosed = (symbol: string) =>
  `Bitget is not accepting orders on ${symbol} right now: the market is closed for this stock token. Bitget trades stock tokens only during their supported hours, and many not on weekends or US holidays. Orders can be placed again once trading reopens.`

export const isRealitySessionRefusal = (reason: unknown): boolean =>
  `${reason ?? ''}`.toLowerCase().includes('current operation is not supported')

export const UTA_MISSING_PERMISSIONS =
  'This Bitget API key does not carry the Unified Trading Account permissions. Edit the key on Bitget, enable UTA management (read) and UTA trading, and save it.'

export const isUtaPermissionRefusal = (reason: unknown): boolean =>
  `${reason ?? ''}`.toLowerCase().includes('uta manage')

/**
 * A unified account starts in Basic mode, which trades spot and USDT/USDC
 * futures only: coin-margined (inverse) futures and cross margin need Advanced
 * mode, which Bitget unlocks only from 1,000 USD of account equity. Bitget refuses such an order with "the data is not exist" followed by
 * "basemode not supported", which tells the user nothing they can act on.
 */
export const UTA_BASIC_MODE_UNSUPPORTED =
  'This order needs your Bitget Unified Trading Account in Advanced mode: Basic mode does not support coin-margined (inverse) futures or cross margin. Bitget offers Advanced mode (Account Mode in the account settings) only to accounts with at least 1,000 USD of equity and no open orders, positions or debts.'

export const isUtaBasicModeRefusal = (reason: unknown): boolean =>
  `${reason ?? ''}`.toLowerCase().includes('basemode not supported')

/**
 * Bitget's unified COIN-M line is a different product from the classic one we
 * list: its symbols carry a `_CM` suffix (BTCUSD_CM), its order quantity is
 * denominated in the quote coin, and it has no preset TP/SL. Routing classic
 * COIN-M pairs to it would size every order in the wrong unit.
 */
export const UTA_COINM_UNSUPPORTED =
  'Bitget COIN-M futures are not supported for Unified Trading Accounts yet. Use USDT-M or USDC-M futures, or a Classic account.'

/**
 * Bitget's inverse perpetuals live only on the unified line, where they carry
 * a `_CM` suffix (`BTCUSD_CM`) that exists to keep them apart from the classic
 * delivery contracts. The platform knows them by the name the classic
 * perpetual had, so the suffix is added on the way out and stripped on the way
 * back (spec 014 §3.2).
 */
export const utaCoinmSymbol = (pair: string): string =>
  pair.endsWith('_CM') ? pair : `${pair}_CM`

export const platformCoinmSymbol = (symbol: string): string =>
  symbol.replace(/_CM$/, '')

export const isUtaCoinmSymbol = (symbol: string): boolean =>
  symbol.endsWith('_CM')

/** What a classic account sees when it picks an inverse perpetual. */
export const COINM_PERP_NEEDS_UTA =
  'Bitget inverse perpetuals can only be traded from a Bitget Unified Trading Account. Upgrade the account to Unified on Bitget to trade this pair.'

/**
 * An inverse order's quantity is a whole number of 1-USD contracts on the
 * unified line, while the platform sizes this product type in the base coin
 * (spec 014 §3.4). One contract is one USD of notional, so the two differ by
 * the price.
 */
export const coinmContracts = (
  base: number,
  price: number,
  minQty = 1,
): number => {
  const contracts = Math.round(base * price)
  return Math.max(contracts, minQty)
}

export const coinmBase = (contracts: number, price: number): number =>
  price > 0 ? contracts / price : 0

/**
 * Which unit a v3 inverse order reports its quantity in.
 *
 * The venue documents one answer for every category and its request format
 * says another (§2.4). Live fills settle it: on `COIN-FUTURES` the quantity
 * is the contracts, and `cumExecValue` is **the same figure** — a filled
 * order for 120 contracts reports `qty`, `cumExecQty` and `cumExecValue` all
 * as `120` against an `avgPrice` of `84350.2`. The two fields therefore carry
 * no unit information when they agree, and that is the ordinary case; the
 * comparison below only decides the ones where the venue ever reports them in
 * different currencies.
 */
export const utaInverseQtyUnit = (order: {
  cumExecQty?: string
  cumExecValue?: string
  avgPrice?: string
}): 'base' | 'quote' => {
  const qty = parseFloat(`${order.cumExecQty ?? ''}`)
  const value = parseFloat(`${order.cumExecValue ?? ''}`)
  const price = parseFloat(`${order.avgPrice ?? ''}`)
  if (!(qty > 0) || !(value > 0) || !(price > 0)) {
    return 'quote'
  }
  // One figure quoted twice: the contracts, as the venue reports them.
  if (Math.abs(qty - value) <= 1e-6 * Math.max(qty, value)) {
    return 'quote'
  }
  const asBase = Math.abs(qty * price - value)
  const asQuote = Math.abs(qty / price - value)
  return asBase <= asQuote ? 'base' : 'quote'
}

/**
 * Which spot symbols are Reality tokens, from v3 instruments `isReality`.
 * Refreshed hourly; a failed refresh is retried after a minute rather than on
 * every candle request.
 */
const REALITY_TTL_MS = 60 * 60 * 1000
const REALITY_RETRY_MS = 60 * 1000

let reality: { symbols: Set<string>; at: number; attemptAt: number } = {
  symbols: new Set(),
  at: 0,
  attemptAt: 0,
}

export const setRealitySymbols = (symbols: Iterable<string> | null) => {
  const now = Date.now()
  reality = symbols
    ? { symbols: new Set(symbols), at: now, attemptAt: now }
    : { ...reality, attemptAt: now }
}

/** The cached set, or `undefined` when it is due a refresh. */
export const getRealitySymbols = (): Set<string> | undefined => {
  const now = Date.now()
  const fresh = now - reality.at <= REALITY_TTL_MS
  const recentlyTried = now - reality.attemptAt <= REALITY_RETRY_MS
  return fresh || recentlyTried ? reality.symbols : undefined
}

/**
 * Reality candles exist only at 1min/5min/15min/1h/4h/1day/1week (every other
 * classic granularity is a 400), and their `1day`/`1week` buckets start at
 * 16:00 UTC — not the UTC midnight every other Bitget pair is served at
 * (`1Dutc`). A request is therefore served from the native interval that
 * divides it evenly and is itself UTC-aligned, and aggregated up
 * (`aggregateCandles`) when the two differ. 4h buckets are UTC-aligned.
 */
export const realityBaseInterval = (
  interval: ExchangeIntervals,
): ExchangeIntervals => {
  switch (interval) {
    case ExchangeIntervals.oneM:
    case ExchangeIntervals.threeM:
      return ExchangeIntervals.oneM
    case ExchangeIntervals.fiveM:
      return ExchangeIntervals.fiveM
    case ExchangeIntervals.fifteenM:
    case ExchangeIntervals.thirtyM:
      return ExchangeIntervals.fifteenM
    case ExchangeIntervals.oneH:
    case ExchangeIntervals.twoH:
    case ExchangeIntervals.sixH:
      return ExchangeIntervals.oneH
    default:
      // 4h, 8h, 12h, 1d, 3d, 1w, 1M
      return ExchangeIntervals.fourH
  }
}

/** The Bitget granularity for a native Reality interval. */
export const realityGranularity = (interval: ExchangeIntervals): string =>
  ({
    [ExchangeIntervals.oneM]: '1min',
    [ExchangeIntervals.fiveM]: '5min',
    [ExchangeIntervals.fifteenM]: '15min',
    [ExchangeIntervals.oneH]: '1h',
    [ExchangeIntervals.fourH]: '4h',
  })[realityBaseInterval(interval)]

/**
 * The interval a NON-Reality Bitget pair's candles are actually read at, for
 * the widths the venue has no granularity of its own for. Everything else is
 * returned unchanged and is requested natively.
 *
 * Measured against the live API 2026-09-22 — an unsupported granularity is
 * answered `400171` naming the accepted set (spec 017 §2.1):
 *
 *   v2 futures   1m 3m 5m 15m 30m 1H 2H 4H 6H 12H 1D 1W ...   — no 8h
 *   v2 spot      1min 3min 5min 15min 30min 1h 4h 6h 12h ...   — no 2h, no 8h
 *   v3 unified   1m 3m 5m 15m 30m 1H 2H 4H 6H 12H 1D 1W ...   — no 8h
 *
 * So `8h` is merged from `4h` everywhere — the coarsest native width that
 * divides it, as `realityBaseInterval` also picks — and `2h` is merged from
 * `1h` on spot only. Both are exact multiples of their base and both align to
 * UTC midnight, so the merge is lossless (`aggregateCandles`).
 *
 * Substituting a different width instead of merging is what made an indicator
 * configured at 8h compute on 6-hour bars, with no error (bug #913).
 */
export const bitgetBaseInterval = (
  interval: ExchangeIntervals,
  futures: boolean,
): ExchangeIntervals => {
  if (interval === ExchangeIntervals.eightH) {
    return ExchangeIntervals.fourH
  }
  if (interval === ExchangeIntervals.twoH && !futures) {
    return ExchangeIntervals.oneH
  }
  return interval
}

/** 1970-01-01 was a Thursday; weeks start on Monday, 4 days later. */
const WEEK_ALIGN_MS = 4 * 24 * 60 * 60 * 1000

/**
 * Candles of a finer interval merged into `stepMs` buckets aligned to UTC
 * (weeks to Monday 00:00 UTC, `MONTH_STEP_MS` to calendar months). Input need not be sorted or deduplicated;
 * the last bucket may be partial, as a live candle is.
 *
 * `wholeWindow`: the read is known to start on a bucket boundary, so a first
 * bucket without its first base bar is one where nothing traded in that bar,
 * not a truncated one, and is kept (spec 069 §2.1).
 */
export const aggregateCandles = (
  candles: CandleResponse[],
  stepMs: number,
  weekly = false,
  wholeWindow = false,
): CandleResponse[] => {
  const offset = weekly ? WEEK_ALIGN_MS : 0
  const seen = new Set<number>()
  const sorted = [...candles]
    .filter((c) => (seen.has(c.time) ? false : (seen.add(c.time), true)))
    .sort((a, b) => a.time - b.time)
  const buckets = new Map<number, CandleResponse>()
  for (const c of sorted) {
    const time =
      stepMs === MONTH_STEP_MS
        ? utcMonthStart(c.time)
        : Math.floor((c.time - offset) / stepMs) * stepMs + offset
    const b = buckets.get(time)
    if (!b) {
      buckets.set(time, { ...c, time })
      continue
    }
    b.high = `${Math.max(+b.high, +c.high)}`
    b.low = `${Math.min(+b.low, +c.low)}`
    b.close = c.close
    b.volume = `${(+b.volume || 0) + (+c.volume || 0)}`
  }
  const result = [...buckets.values()]
  // A range that starts mid-bucket leaves the first bucket without its open;
  // drop it rather than report a truncated candle as a whole one. That holds
  // whether or not anything follows it: guarding on `length > 1` left the
  // single-bucket case returning a bar that held only the tail of its bucket
  // — stamped at the bucket's start, indistinguishable from a whole one, and
  // written into the archive as permanent history (bug #917, spec 020). An
  // empty result is the honest answer and callers read it as a gap still to
  // fill. Same shape as the sibling helper in `kraken/candles.ts`.
  if (!wholeWindow && result.length && sorted[0].time !== result[0].time) {
    result.shift()
  }
  return result
}

export type UtaCategory =
  'SPOT' | 'USDT-FUTURES' | 'USDC-FUTURES' | 'COIN-FUTURES'

export const utaFuturesCategory = (symbol: string): UtaCategory =>
  symbol.endsWith('USDT') ? 'USDT-FUTURES' : 'USDC-FUTURES'

/** v3 answers `yes`/`YES`, `no`/`NO` depending on the endpoint. */
const yes = (v: unknown) => `${v ?? ''}`.toLowerCase() === 'yes'

const num = (v: unknown) => {
  const n = parseFloat(`${v ?? ''}`)
  return Number.isFinite(n) ? n : 0
}

export type UtaOrder = {
  orderId: string
  clientOid: string
  category: string
  symbol: string
  orderType: string
  side: string
  price: string
  qty: string
  amount?: string
  cumExecQty: string
  cumExecValue: string
  avgPrice: string
  orderStatus: string
  posSide?: string
  holdMode?: string
  reduceOnly?: string
  feeDetail?: { feeCoin?: string; fee?: string }[]
  createdTime: string
  updatedTime: string
  /** Who placed the order and why. Order history only. */
  delegateType?: string
}

const utaOrderStatus = (status: string): OrderStatusType => {
  if (status === 'live' || status === 'new') {
    return 'NEW'
  }
  if (status === 'partially_filled') {
    return 'PARTIALLY_FILLED'
  }
  if (status === 'filled') {
    return 'FILLED'
  }
  return 'CANCELED'
}

/**
 * v3 orders are one shape for every category. Unlike classic futures, `side`
 * is always the direction of the order itself (hedge mode says which position
 * it acts on through `posSide`), so there is no open/close inversion to undo.
 */
export const convertUtaOrder = (
  order: UtaOrder,
  inverse = false,
): CommonOrder => {
  const futures = `${order.category}`.toUpperCase().includes('FUTURES')
  const market = order.orderType === 'market'
  const result: CommonOrder = {
    ...normalizeOrderFees(
      (order.feeDetail ?? []).map((f) => ({
        amount: f?.fee,
        asset: `${f?.feeCoin ?? ''}`,
      })),
      // v3 writes a charge as a positive number, unlike classic spot/futures.
      'charge-positive',
    ),
    symbol: inverse ? platformCoinmSymbol(order.symbol) : order.symbol,
    orderId: order.orderId,
    clientOrderId: order.clientOid,
    transactTime: +order.updatedTime,
    updateTime: +order.createdTime,
    price: market ? `${num(order.avgPrice) || num(order.price)}` : order.price,
    origQty: order.qty,
    executedQty: order.cumExecQty,
    cummulativeQuoteQty: order.cumExecValue,
    status: utaOrderStatus(order.orderStatus),
    type: market ? 'MARKET' : 'LIMIT',
    side: order.side === 'sell' ? 'SELL' : 'BUY',
    fills: [],
  }
  if (futures) {
    result.reduceOnly = yes(order.reduceOnly)
    result.positionSide =
      order.holdMode === 'hedge_mode'
        ? order.posSide === 'short'
          ? PositionSide.SHORT
          : PositionSide.LONG
        : PositionSide.BOTH
  }
  // An inverse order is sized in 1-USD contracts on the venue and in the base
  // coin everywhere else (spec 014 §3.4). Without a price there is nothing to
  // convert with, and the venue's own figures are left as they came.
  const price = num(order.avgPrice) || num(order.price)
  if (inverse && price > 0 && utaInverseQtyUnit(order) === 'quote') {
    result.origQty = `${coinmBase(num(order.qty), price)}`
    result.executedQty = `${coinmBase(num(order.cumExecQty), price)}`
    // The contracts themselves are the traded notional.
    result.cummulativeQuoteQty = order.cumExecQty
  }
  return result
}

/** `delegateType` of the orders the venue places to settle a contract. */
const UTA_SETTLEMENT = [
  'off_close',
  'delivery_close_long',
  'delivery_close_short',
]

/**
 * The order that settled a coin-margined contract, as an account fill, or
 * `undefined` for any other order and for one that executed nothing at a known
 * price (spec 077 §4.4). Its fee is charged in the base coin, so none is given.
 */
export const utaSettlementFill = (order: UtaOrder): AccountFill | undefined => {
  if (
    !UTA_SETTLEMENT.includes(`${order.delegateType ?? ''}`) ||
    !(num(order.cumExecQty) > 0) ||
    !(num(order.avgPrice) > 0)
  ) {
    return undefined
  }
  const o = convertUtaOrder(order, true)
  return {
    fillId: order.orderId,
    orderId: order.orderId,
    clientOrderId: '',
    symbol: o.symbol,
    side: order.side === 'sell' ? 'SELL' : 'BUY',
    price: order.avgPrice,
    quantity: o.executedQty,
    timestamp: +order.updatedTime,
    fillType: 'settlement',
  }
}

export type UtaPosition = {
  symbol: string
  posSide: string
  holdMode?: string
  marginMode: string
  positionBalance: string
  total: string
  leverage: string
  avgPrice: string
  unrealisedPnl: string
  updatedTime: string
}

export const convertUtaPosition = (
  position: UtaPosition,
  inverse = false,
): PositionInfo => ({
  symbol: inverse ? platformCoinmSymbol(position.symbol) : position.symbol,
  initialMargin: position.positionBalance,
  maintMargin: position.positionBalance,
  unrealizedProfit: position.unrealisedPnl,
  positionInitialMargin: position.positionBalance,
  openOrderInitialMargin: position.positionBalance,
  leverage: position.leverage,
  isolated: position.marginMode === 'isolated',
  entryPrice: position.avgPrice,
  maxNotional: '',
  // v3 names the side of every position, one-way included.
  positionSide:
    position.posSide === 'short' ? PositionSide.SHORT : PositionSide.LONG,
  // Inverse positions are held in 1-USD contracts; the platform holds this
  // product type in the base coin (spec 014 §3.4).
  positionAmt:
    inverse && num(position.avgPrice) > 0
      ? `${coinmBase(num(position.total), num(position.avgPrice))}`
      : position.total,
  notional: '',
  isolatedWallet: '',
  updateTime: +position.updatedTime,
  bidNotional: '',
  askNotional: '',
})

export type UtaAsset = {
  coin: string
  equity?: string
  balance?: string
  available?: string
  locked?: string
  usdValue?: string
}

/**
 * One unified wallet backs spot and futures alike. `free` and `locked` must be
 * a partition of the coin's total (consumers render `free + locked` as the
 * total), so `locked` is whatever the venue does not report as available —
 * order-frozen funds plus margin committed to positions — rather than the
 * order-frozen `locked` field alone, which would leave position margin in
 * `free` and count it twice.
 *
 * Spot is the exception (spec 074): the venue takes order-held funds out of
 * `balance` and reports them per coin in `locked`, so that figure is used on
 * every coin. The larger of it and `balance - available` is taken, so a hold
 * still inside `balance` is not counted twice.
 *
 * The futures per-coin figures leave out what resting orders and positions
 * hold:
 * `balance` and `equity` both shrink as a ladder is placed (a live COIN-M
 * account read balance = equity 0.00088924 BTC while the venue showed
 * 0.007488). The account's USD `totalEquity` (`accountEquity` over REST) is
 * the venue's own total, so its excess over the coins' `usdValue` is held
 * funds (less the account's open P&L, which a balance leaves out, as the
 * classic futures path does). It is credited at the coin's own price when
 * exactly one reported coin can hold it — a COIN-M margin coin, or the USDT-M
 * margin coin; with several candidates there is no honest split and the coin
 * figures stand (spec 030). On spot, not when another coin reports a
 * hold: the excess is that coin's.
 */
export const convertUtaAssets = (
  assets: UtaAsset[],
  coins?: string[],
  totalEquityUsd?: unknown,
  unrealisedPnlUsd?: unknown,
  spot = false,
): FreeAsset => {
  const all = assets ?? []
  const kept = all.filter((a) => !coins || coins.includes(a.coin))
  const priced = kept.filter((a) => num(a.balance) > 0 && num(a.usdValue) > 0)
  const heldUsd =
    num(totalEquityUsd) -
    num(unrealisedPnlUsd) -
    all.reduce((sum, a) => sum + num(a.usdValue), 0)
  // `totalEquity` is rounded to cents; below that it is rounding, not funds.
  const holder =
    heldUsd > 0.01 &&
    priced.length === 1 &&
    !(spot && all.some((a) => a !== priced[0] && num(a.locked) > 0))
      ? priced[0]
      : null
  return kept.map((a) => {
    const held = a === holder ? (heldUsd * num(a.balance)) / num(a.usdValue) : 0
    const balance = (num(a.balance) || num(a.available) + num(a.locked)) + held
    const free = Math.min(Math.max(num(a.available), 0), balance)
    const locked = Math.max(balance - free, spot ? num(a.locked) : 0)
    return { asset: a.coin, free, locked }
  })
}
