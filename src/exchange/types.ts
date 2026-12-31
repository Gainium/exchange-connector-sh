export type AssetClass =
  'crypto' | 'stock' | 'etf' | 'commodity' | 'metal' | 'forex' | 'index'

export type ExchangeInfo = {
  wsCode?: string
  code?: string
  // Asset class of the instrument. Producers set this where the exchange exposes
  // an authoritative signal (e.g. Bitget `isRwa`); consumers (main-app) refine /
  // default it. Absent => treat as 'crypto'. See platform Danger List #1.
  assetClass?: AssetClass
  baseAsset: {
    minAmount: number
    maxAmount: number
    step: number
    name: string
    maxMarketAmount: number
    multiplier?: number
  }
  quoteAsset: {
    minAmount: number
    name: string
    precision?: number
  }
  maxOrders: number
  priceAssetPrecision: number
  // Whether the market is a canonical / officially-curated listing on its
  // exchange. Currently only Hyperliquid spot sets it (HL `isCanonical` OR a
  // Unit-bridged asset); everything else leaves it undefined = treated as
  // canonical. The dashboard's "Canonical only" pair-picker toggle filters on
  // `=== false` so non-HL exchanges are unaffected.
  isCanonical?: boolean
  // Clean equity ticker behind a tokenized-stock market (`AAPL` for Bitget's
  // `rAAPL`), set only where the exchange itself marks the market as a wrapper
  // (Bitget v3 `isReality`). Consumers use it for logo/name lookup instead of
  // guessing from the symbol's shape. Absent => the base name is the ticker.
  underlying?: string
  priceMultiplier?: {
    up: number
    down: number
    decimals?: number
  }
  type?: string
  crossAvailable?: boolean
  // Delivery (expiry) time, ms epoch, of a DATED futures contract, from the
  // exchange's instrument info (Bybit `deliveryTime`, Binance `deliveryDate`
  // on non-perpetual `contractType`s, KuCoin `expireDate`). Absent for
  // perpetuals, spot and exchanges that do not publish it. Consumers keep
  // dated contracts out of bulk pair selection and stop opening deals on them
  // near delivery. See `helpers/deliveryTime.ts`.
  deliveryTime?: number
}
export type PositionInfo = {
  symbol: string
  initialMargin: string
  maintMargin: string
  unrealizedProfit: string
  positionInitialMargin: string
  openOrderInitialMargin: string
  leverage: string
  isolated: boolean
  entryPrice: string
  maxNotional: string
  positionSide: PositionSide_LT
  positionAmt: string
  notional: string
  isolatedWallet: string
  updateTime: number
  bidNotional: string
  askNotional: string
  positionId?: string
}

export enum TradeTypeEnum {
  all = 'all',
  margin = 'margin',
  spot = 'spot',
  futures = 'futures',
}

/** Tri-state so "we could not find out" is never confused with "no".
 *  Every consumer must treat `unknown` as "do not act", not as a failure. */
export type PermissionState = 'yes' | 'no' | 'unknown'

/**
 * What an exchange says a set of API credentials is *allowed* to do, as
 * opposed to what Gainium needs it to do.
 *
 * Gainium only ever needs read + trade, and never withdrawal. Historically
 * nothing verified that a stored key was actually limited that way, so the
 * property was assumed rather than enforced. This type is how we enforce it.
 */
export type KeyPermissions = {
  /** Can this key move funds off the exchange? Gainium never needs this. */
  withdraw: PermissionState
  /**
   * Can this key move funds *between accounts on the same exchange*?
   * Not withdrawal, but still a fund-movement capability Gainium never uses:
   * Bybit's universal-transfer can move balances between a user's own
   * sub-accounts with no withdrawal scope at all. Worth recording.
   */
  transfer: PermissionState
  /** Whether the key is bound to an IP allowlist. Unrestricted = usable from
   *  anywhere the key leaks to, which is its own risk signal. */
  ipRestricted: PermissionState
  /** The bound addresses, when the exchange discloses them. */
  ips?: string[]
  /** Human-readable provenance (the raw permission string, or why we could not
   *  tell). Surfaced to admins for forensics — must never contain the key. */
  detail?: string
  /** ms epoch at which this was observed. A key's permissions can change after
   *  it passes verification, so a reading is only as good as its timestamp. */
  checkedAt: number
}

export type VerifyResponse = {
  status: boolean
  reason: string
  /** Optional so every existing consumer of this cross-service contract keeps
   *  working unchanged (see the Danger List in the root CLAUDE.md). */
  permissions?: KeyPermissions
}

export enum MarginType {
  ISOLATED = 'ISOLATED',
  CROSSED = 'CROSSED',
}

export type CandleResponse = {
  open: string
  high: string
  low: string
  close: string
  time: number
  volume: string
}

export type TradeResponse = {
  aggId: string
  symbol: string
  price: string
  quantity: string
  firstId: number
  lastId: number
  timestamp: number
}

/**
 * One execution on the ACCOUNT — not a public market trade (`TradeResponse`).
 *
 * `clientOrderId` is the id WE supplied when placing the order, which is what
 * makes this reconcilable: a fill the venue reports against one of our client
 * order ids, for an order we recorded as cancelled-and-unfilled, is a fill we
 * lost — provable per fill, with no inference about margin or position size.
 * A trade the user placed by hand carries no client order id of ours and is
 * therefore excluded by construction rather than having to be reasoned away.
 */
export type AccountFill = {
  fillId: string
  orderId: string
  clientOrderId: string
  symbol: string
  side: 'BUY' | 'SELL'
  price: string
  quantity: string
  timestamp: number
  /**
   * Venue's own classification, passed through for diagnostics. A venue whose
   * forced-close names differ from the others' reports those in the shared
   * vocabulary instead (Bybit `BustTrade` → `liquidation`, `AdlTrade` →
   * `unwindCounterparty`), so callers recognise them without a per-venue case.
   */
  fillType?: string
  /**
   * Who placed the order, as the venue records it, where it does (Bitget
   * `enterPointSource`: `API`, `WEB`, `IOS`, `ANDROID`, `SYS`). Lets a caller
   * tell an API order (a bot's) from a hand trade on a venue whose fills carry
   * no client order id. Absent on venues that do not say.
   */
  source?: string
  /** Fee paid on this fill in the quote coin, positive, where the venue says. */
  fee?: string
  /**
   * Fee as the venue charged it, positive, in `feeAsset`, where that is not
   * the quote coin and so `fee` is absent (Aster charges in ASTER when the
   * account pays fees with it). A caller pricing it converts it itself.
   */
  feeCharged?: string
  feeAsset?: string
  /**
   * Profit or loss the venue booked on this fill, where it says (Binance
   * futures `realizedPnl`). Passed through for diagnostics.
   */
  realizedPnl?: string
}

/**
 * An API wallet ("agent") approved on a wallet-signed venue's account, as the
 * venue lists it (Aster `GET /fapi/v3/agent`). Read with the account's own
 * agent; main-app syncs `expired` to warn before an agent lapses.
 */
export type ExchangeAgent = {
  agentAddress: string
  agentName: string
  /** Expiry, ms epoch. */
  expired: number
  ipWhitelist: string
  canRead: boolean
  canSpotTrade: boolean
  canPerpTrade: boolean
  canWithdraw: boolean
}

/**
 * A wallet that approved our builder fee, from the BUILDER's own list
 * (Aster `GET /fapi/v3/builder/approvedUserList`). `maxFeeRate` is the cap
 * the wallet approved, as a fraction (0.0005 = 0.05 %).
 */
export type BuilderApprovedUser = {
  userAddress: string
  maxFeeRate: number
}

export type FundingRateResponse = {
  /** Universal symbol, e.g. BTCUSDT */
  symbol: string
  /** Settled funding rate as a fraction, e.g. -0.000123 */
  fundingRate: number
  /** Settlement time in milliseconds */
  fundingTime: number
  /**
   * Mark price associated with the funding charge, when the exchange supplies
   * it (currently Binance USDM). Absent otherwise — the publisher resolves it.
   */
  markPrice?: number
}

export enum ExchangeIntervals {
  oneM = '1m',
  threeM = '3m',
  fiveM = '5m',
  fifteenM = '15m',
  thirtyM = '30m',
  oneH = '1h',
  twoH = '2h',
  fourH = '4h',
  sixH = '6h',
  eightH = '8h',
  twelveH = '12h',
  oneD = '1d',
  threeD = '3d',
  oneW = '1w',
  oneMonth = '1M',
}

export type AllPricesResponse = {
  pair: string
  price: number
}

export enum ExchangeEnum {
  binance = 'binance',
  kucoin = 'kucoin',
  kucoinLinear = 'kucoinLinear',
  kucoinInverse = 'kucoinInverse',
  ftx = 'ftx',
  bybit = 'bybit',
  mexc = 'mexc',
  binanceUS = 'binanceUS',
  ftxUS = 'ftxUS',
  binanceCoinm = 'binanceCoinm',
  binanceUsdm = 'binanceUsdm',
  bybitCoinm = 'bybitInverse',
  bybitUsdm = 'bybitLinear',
  okx = 'okx',
  okxLinear = 'okxLinear',
  okxInverse = 'okxInverse',
  coinbase = 'coinbase',
  bitget = 'bitget',
  bitgetUsdm = 'bitgetUsdm',
  bitgetCoinm = 'bitgetCoinm',
  hyperliquid = 'hyperliquid',
  hyperliquidLinear = 'hyperliquidLinear',
  kraken = 'kraken',
  krakenUsdm = 'krakenUsdm',
  krakenCoinm = 'krakenCoinm',
  // Aster spot, and Aster perpetuals (USDⓈ-M style; USDT/USD1/USDC/U margined).
  aster = 'aster',
  asterUsdm = 'asterUsdm',
}

export enum ExchangeDomain {
  us = 'us',
  com = 'com',
}

export enum Futures {
  usdm = 'usdm',
  coinm = 'coinm',
  null = 'null',
}

export enum CoinbaseKeysType {
  legacy = 'legacy',
  cloud = 'cloud',
}

export enum OKXSource {
  my = 'my',
  app = 'app',
  com = 'com',
}

export enum TypeOrderEnum {
  swap = 'swap',
  regular = 'regular',
  stop = 'stop',
  dealStart = 'dealStart',
  dealRegular = 'dealRegular',
  dealTP = 'dealTP',
}

export type TypeOrder =
  | typeof TypeOrderEnum.swap
  | typeof TypeOrderEnum.regular
  | typeof TypeOrderEnum.stop
  | typeof TypeOrderEnum.dealStart
  | typeof TypeOrderEnum.dealRegular
  | typeof TypeOrderEnum.dealTP
export const BUY = 'BUY'
export const SELL = 'SELL'
export const OK = 'OK'
export const NOTOK = 'NOTOK'

export enum StatusEnum {
  ok = 'OK',
  notok = 'NOTOK',
}

export type OrderTypes = typeof BUY | typeof SELL
export interface BaseSchema {
  created?: Date
  updated?: Date
  _id: any
}

export type ExchangeLimitUsage = { type: string; value: number }[]

export type ExcludeDoc<T> = Omit<T, keyof Document> & BaseSchema

export type TimeProfile = {
  attempts: number
  incomingTime: number
  outcomingTime: number
  inQueueStartTime: number
  inQueueEndTime: number
  exchangeRequestStartTime: number
  exchangeRequestEndTime: number
}

export type ReturnGood<T> = {
  status: StatusEnum.ok
  data: T
  reason?: null
  /** Part of the read failed: rows may be missing. Only set when true. */
  incomplete?: boolean
  /**
   * Hyperliquid: builder dexes this answer says nothing about, because they
   * were not asked (`*`: the dex list itself never loaded). Only set when there
   * are some. Not a failure: rows of every other dex are all there.
   */
  skippedDexes?: string[]
  usage: ExchangeLimitUsage
  timeProfile: TimeProfile
}

export type ReturnBad = {
  status: StatusEnum.notok
  data: null
  reason: string
  usage: ExchangeLimitUsage
  timeProfile: TimeProfile
}

export type BaseReturn<T = any> = ReturnGood<T> | ReturnBad

/**
 * What one wallet of the account holds of an asset. `free` and `locked` are
 * null when that wallet could not be read: unknown, never zero.
 */
export type WalletBalance = {
  /** The venue's name for the wallet; empty for the main one. */
  wallet: string
  free: number | null
  locked: number | null
}

type Asset = {
  asset: string
  free: number
  locked: number
  /**
   * Set only when the venue keeps this asset in separate wallets and an order
   * can use just the one it trades from (Hyperliquid perps: the main wallet and
   * one per builder market). `free` / `locked` above stay the sum of the
   * wallets that were read. A wallet missing from the list is empty. Field
   * absent: one wallet, or the venue pools them.
   */
  wallets?: WalletBalance[]
}

export type FreeAsset = Asset[]

/**
 * One asset's balance exactly as the venue reported it, before it is reduced
 * to free/locked. Only Kraken spot (`BalanceEx`) answers this; the fields are
 * the venue's decimal strings. It never carries a credential.
 */
export type RawBalanceRow = {
  asset: string
  balance: string
  credit: string
  credit_used: string
  hold_trade: string
}

/** One open linear position as the venue reported it (spec 073). */
export type VenueAccountPosition = {
  symbol: string
  settleCoin: string
  side: string | null
  size: string | null
  positionIdx: number
  positionStatus: string | null
  avgPrice: string | null
  positionValue: string | null
  markPrice: string | null
  liqPrice: string | null
  leverage: string | null
  unrealisedPnl: string | null
  createdTime: string | null
  updatedTime: string | null
}

/**
 * A unified account as the venue reported it: read-only, stored nowhere. Only
 * Bybit answers. Figures are the venue's decimal strings; null = not given,
 * which is not zero. It never carries a credential.
 */
export type VenueAccount = {
  /** When the read finished, ms. */
  time: number
  marginMode: string | null
  unifiedMarginStatus: number | null
  totalAvailableBalance: string | null
  usdt: {
    walletBalance: string | null
    equity: string | null
    unrealisedPnl: string | null
    spotBorrow: string | null
    locked: string | null
  } | null
  /** What the venue would accept as a spot order for this symbol and side. */
  spotLimit: {
    symbol: string | null
    side: string | null
    /** Excludes anything that could be borrowed. */
    spotMaxTradeAmount: string | null
    /** Includes it when spot margin is on. */
    maxTradeAmount: string | null
  }
  positions: VenueAccountPosition[]
}

/**
 * One account-log entry as the venue booked it — fee, realised P&L and price
 * of a fill, liquidation, funding or transfer. Only Kraken Futures answers.
 * The venue reports no quantity here; join `execution` to `AccountFill.fillId`
 * for the size. Numbers are the venue's, never recomputed; absent = null.
 */
export type AccountLogEntry = {
  id: number
  date: string
  timestamp: number | null
  /** The venue's entry type, e.g. `futures trade`, `liquidation fee`. */
  info: string
  asset: string
  contract: string | null
  /** The fill / execution id this entry books, when it books one. */
  execution: string | null
  fee: number | null
  realizedPnl: number | null
  realizedFunding: number | null
  tradePrice: number | null
  markPrice: number | null
  liquidationFee: number | null
  oldBalance: number | null
  newBalance: number | null
  marginAccount: string | null
  bookingUid: string | null
}

export type FuturesFreeAsset = Omit<Asset, 'locked'>[]
export type UserFee = {
  maker: number
  taker: number
  /**
   * Where this rate came from. `venue` = the exchange told us what THIS
   * account pays. `ladder` = we could not ask, so this is the published
   * schedule's entry rung — a guess that is wrong for anyone not on the
   * bottom tier, and on Kraken is currently stale enough to match no real
   * tier at all (its first rung reads 0.40%/0.25%; Kraken's live Tier 1 is
   * 0.80%/0.40%).
   *
   * It exists so the CALLER can name the account: the connector receives only
   * credentials (`AuthData` has no userId or uuid), so it can never say whose
   * lookup degraded — but main-app's fee sweep knows exactly which user and
   * connection it is asking for, and can log it the moment it sees `ladder`.
   * Without this the fallback is invisible: it returns a plausible number,
   * `status` is OK, and the stale rate is silently written to the user's fees.
   *
   * Optional and additive — absent means "not reported", never "venue".
   */
  source?: 'venue' | 'ladder'
}
export type OrderStatusType = 'CANCELED' | 'FILLED' | 'NEW' | 'PARTIALLY_FILLED'

export type OrderTypeT = 'LIMIT' | 'MARKET'

export type OrderSideType = 'BUY' | 'SELL'

export type CommonOrder = {
  /**futures */
  positionSide?: PositionSide_LT
  reduceOnly?: boolean
  closePosition?: boolean
  timeInForce?: string
  cumQuote?: string
  cumBase?: string
  cumQty?: string
  avgPrice?: string
  /**spot */
  symbol: string
  orderId: string | number
  clientOrderId: string
  transactTime?: number
  updateTime: number
  price: string
  origQty: string
  executedQty: string
  cummulativeQuoteQty?: string
  status: OrderStatusType
  type: OrderTypeT
  side: OrderSideType
  // Something the user should know about an order the venue ACCEPTED, e.g. a
  // Bitget Reality token with nobody on the other side of the book right now.
  // Never a refusal: those are the call's `reason`.
  notice?: string
  fills?: {
    price: string
    qty: string
    commission: string
    commissionAsset: string
    tradeId: string
  }[]
  /**
   * The fee the VENUE actually charged for this order, as the venue reports
   * it — never a rate we applied ourselves.
   *
   * This exists because `deal.commission` has always been an ESTIMATE
   * (`qty * price * storedFeeRate`), and an estimate is only ever as good as
   * the stored rate. That assumption does not hold: Kraken accounts are
   * routinely found carrying a rate matching no tier in Kraken's live schedule
   * (the public ladder we fall back to is stale — its first rung, 0.40%/0.25%,
   * is not a real tier; Kraken's actual Tier 1 is 0.80%/0.40%), so the
   * "commission" booked against those deals can be about half the true cost. An
   * observed fee cannot go stale the way a cached rate can.
   *
   * Optional and additive on purpose: `CommonOrder` is the platform's most
   * load-bearing contract (root CLAUDE.md Danger List #1). A venue that does
   * not report a fee simply omits it, and callers keep their existing
   * estimate — a missing fee must never book as zero cost.
   */
  feePaid?: string
  /**
   * WHICH side of the pair the fee came out of. Not derivable in general and
   * never to be assumed: Kraken charges quote on a buy and base on a sell (its
   * `oflags` default `fciq`/`fcib`), Binance-shaped venues normally take it
   * from the asset received, and some accounts pay in a third asset entirely.
   * Maps directly onto main-app's `deal.feePaid.{base,quote}` without any
   * symbol string-splitting.
   */
  feeSide?: 'base' | 'quote'
  /**
   * The fee asset's TICKER, as the venue named it. Most venues answer the
   * currency question this way rather than by naming a side, and the ticker
   * may be neither side of the pair (BNB on Binance, BGB on Bitget, KCS on
   * KuCoin). Resolving it against the pair is the consumer's job — it is the
   * side that knows the order's `baseAsset`/`quoteAsset`. When set, `feeSide`
   * is absent.
   */
  feeAsset?: string
  /**
   * Set INSTEAD of `feePaid`/`feeAsset` when a single order's fee was charged
   * in more than one currency — a partial BNB/BGB deduction that covers some
   * of the fee and leaves the rest in the quote asset.
   *
   * The legs are deliberately not summed: they are different currencies, and
   * adding them would mean inventing an FX rate here, which is the same class
   * of assumption that made the stored fee rate untrustworthy in the first
   * place. `feePaid` is left unset in this case so that a consumer reading
   * only `feePaid` cannot mistake one leg for the whole cost.
   */
  feeBreakdown?: { asset: string; amount: string }[]
}

/**
 * One order in a bulk placement request. LIMIT only, and `newClientOrderId` is
 * REQUIRED — it is how the caller matches an answer back to the order it asked
 * for, and a venue reply that only says "order 3 failed" is useless without it.
 */
export type BatchOpenOrder = {
  side: OrderTypes
  quantity: number
  price: number
  newClientOrderId: string
  type?: OrderTypeT
}

/**
 * The answer for ONE order of a bulk placement, positionally aligned with the
 * request and carrying the caller's own `newClientOrderId` so alignment is
 * never the only thing holding the two together.
 *
 * Exactly one of `order` / `reason` is set:
 *
 * - `order` — placed. A REAL order (re-read from the venue, or built from what
 *   was sent plus the id the venue issued), never synthesised zeros.
 * - `reason` — THIS order was definitively refused by the venue, in the
 *   venue's own words. A whole-batch failure is a `notok` `BaseReturn`
 *   instead, so the caller can tell "none of these were placed" from "this one
 *   was rejected".
 *
 * An order that was placed must never be reported as absent: the caller's
 * recovery for an unanswered order is to place it again, which on a
 * successfully placed order is a duplicate live order.
 */
export type BatchOpenResult = {
  newClientOrderId: string
  order?: CommonOrder
  reason?: string
}

export type FuturesOrderType_LT =
  | 'LIMIT'
  | 'MARKET'
  | 'STOP'
  | 'TAKE_PROFIT'
  | 'STOP_MARKET'
  | 'TAKE_PROFIT_MARKET'
  | 'TRAILING_STOP_MARKET'

export type PositionSide_LT = 'BOTH' | 'SHORT' | 'LONG'

export const enum PositionSide {
  BOTH = 'BOTH',
  SHORT = 'SHORT',
  LONG = 'LONG',
}

export type LeverageBracket = {
  symbol: string
  leverage: number
  step: number
  min: number
}

export type WorkingType_LT = 'MARK_PRICE' | 'CONTRACT_PRICE'

export type FuturesCommonOrder = {
  avgPrice: string
  origType: FuturesOrderType_LT
  positionSide: PositionSide_LT
  reduceOnly: boolean
  closePosition: boolean
  timeInForce: string
  priceRate: string
  stopPrice: string
  workingType: WorkingType_LT
  symbol: string
  orderId: number | string
  clientOrderId: string
  updateTime: number
  price: string
  origQty: string
  executedQty: string
  status: OrderStatusType
  type: OrderTypeT
  side: OrderSideType
}

type AdditionalOrderData = {
  _id?: string
  exchange: ExchangeEnum
  exchangeUUID: string
  typeOrder: TypeOrder
  botId: string
  userId: string
  dealId?: string
  baseAsset: string
  quoteAsset: string
  origPrice: string
}

export type Order = CommonOrder & AdditionalOrderData

export type FuturesOrder = FuturesCommonOrder & AdditionalOrderData

export const maxTime = 2 * 60 * 1000

export type RebateRecord = {
  customerId: string
  email: string
  income: string
  asset: string
  symbol: string
  time: number
  orderId: number
  tradeId: number
}

export type RebateOverview = {
  unit: string
  rebateVol: string
  time: number
}

/**
 * Per-trader rebate, as the BROKER sees it. `customerId` is whatever identifies
 * the trader to the referral program: the id we registered for them via
 * {@link Exchange.setReferralCustomerId}, or — when nothing was ever registered
 * — a MASKED email (`el***87@***.com`), which is useless as a join key. Callers
 * that need per-user attribution must register ids first.
 */
export type TraderSummary = {
  customerId: string
  unit: string
  tradeVol: string
  rebateVol: string
  time: number
}

/**
 * Whether a set of user credentials actually earns us broker commission.
 *
 * Binance pays only when BOTH flags hold, so neither one alone is an answer:
 *  - `isNewUser`  — the account signed up AFTER we joined the broker program.
 *                   Fixed forever at that account's signup; no way to change it.
 *  - `rebateWorking` — the account is not bound to some other referral and is
 *                   below VIP 3. Unlike `isNewUser` this can flip either way
 *                   over the account's life, so it has to be re-checked.
 *
 * `supported: false` means the venue has no such API at all — read it as "no
 * opinion", never as "not earning".
 */
export type ReferralStatus = {
  /** Bare agent/broker code the check ran against (no `x-` clientOrderId prefix). */
  code: string
  isNewUser: boolean
  rebateWorking: boolean
  /** `isNewUser && rebateWorking` — the only field that answers "are we paid?". */
  earning: boolean
  supported: boolean
}

export enum BybitHost {
  eu = 'eu',
  com = 'com',
  nl = 'nl',
  tr = 'tr',
  kz = 'kz',
  ge = 'ge',
}

export const bybitHostMap: Record<BybitHost, string> = {
  [BybitHost.eu]: 'https://api.bybit.eu',
  [BybitHost.com]: 'https://api.bybit.com',
  [BybitHost.nl]: 'https://api.bybit.eu',
  [BybitHost.tr]: 'https://api.bybit-tr.com',
  [BybitHost.kz]: 'https://api.bybit.kz',
  [BybitHost.ge]: 'https://api.bybitgeorgia.ge',
}
