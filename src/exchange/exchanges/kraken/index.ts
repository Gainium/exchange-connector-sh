import AbstractExchange, {
  type BookTicker,
  Exchange,
} from '../../abstractExchange'
import { noBookTicker, toBookTicker } from '../bookTicker'
import {
  AllPricesResponse,
  BaseReturn,
  BatchOpenOrder,
  BatchOpenResult,
  CandleResponse,
  FundingRateResponse,
  CommonOrder,
  ExchangeInfo,
  ExchangeIntervals,
  AccountFill,
  FreeAsset,
  RawBalanceRow,
  AccountLogEntry,
  LeverageBracket,
  OrderStatusType,
  OrderTypes,
  OrderTypeT,
  StatusEnum,
  UserFee,
  TradeResponse,
  Futures,
  PositionSide,
  PositionInfo,
  MarginType,
  TimeProfile,
  RebateOverview,
  RebateRecord,
  KeyPermissions,
} from '../../types'
import {
  krakenWithdrawState,
  unknownPermissions,
} from '../../helpers/keyPermissions'
import {
  SpotClient,
  DerivativesClient,
  krakenNonceFromError,
} from '../../../kraken-custom'
import limitHelper, { krakenCancelCostForAge } from './limit'
import { krakenLadderFee, krakenOrderFee } from './fees'
import { krakenSpotFreeLocked, krakenSpotRawRow } from './balance'
import {
  krakenAccountLogCount,
  krakenAccountLogRow,
  KrakenAccountLogRaw,
} from './accountLog'
import {
  aggregateCandles,
  krakenSpotCandleSource,
  krakenSpotWindowIsUnreachable,
} from './candles'
import { MONTH_STEP_MS } from '../../helpers/candleMonth'
import { readMergedCandles } from '../../helpers/mergedCandles'
import { Logger } from '@nestjs/common'
import { createHash, randomUUID } from 'crypto'
import { sleep } from '../../../utils/sleepUtils'
import { round } from '../../../utils/math'
import { safeStringify } from '../../../utils/redact'
import {
  FuturesCancelOrderStatus,
  FuturesGetCandlesParams,
  FuturesOrderEvent,
  FuturesOrderJson,
} from '@siebly/kraken-api'

class KrakenError extends Error {
  code: string

  constructor(message: string, code: string) {
    super(message)
    this.code = code
  }
}

/**
 * Authoritative per-symbol asset class from Kraken Futures' `category` field on
 * the `/derivatives/api/v3/instruments` response. Kraken's OWN classification —
 * no name heuristics. Tokenized equities are `xStocks`/`Pre-IPO`; FX perps are
 * `Forex`; oil etc. is `Commodities`. NOTE: `Real-world assets` and `DTF` are
 * Kraken's CRYPTO narrative buckets (VET, CFG, LCAP…), so they stay crypto.
 * Crypto categories (Layer 1/DeFi/Meme/…) and `''` → undefined (main-app
 * defaults to crypto). Kraken SPOT carries no class signal (every `aclass_base`
 * is `currency`), so only the futures path is classified.
 */
function krakenFuturesAssetClass(
  category?: string,
): ExchangeInfo['assetClass'] {
  switch (category) {
    case 'xStocks':
    case 'Pre-IPO':
      return 'stock'
    case 'Forex':
      return 'forex'
    case 'Commodities':
      return 'commodity'
    default:
      return undefined
  }
}

/**
 * Collapse Kraken's tokenized AssetPairs to one entry per xStock market.
 *
 * Since late Nov 2026 Kraken lists every xStock twice, under the `…x` pair
 * (`AAPLxUSD`, base `AAPLx`) and under an `…SPV` twin (`AAPLSPVUSD`, base
 * `AAPLSPV`), each with its own altname. The SPV book is quoted in different
 * units (the `x` asset carries a `token_multiplier`), so it is a different
 * instrument: never merge it into, or rename it as, the `x` pair. Drop an SPV
 * entry only when its `x` twin with the same quote is in the same response;
 * keep a lone SPV entry. Result is keyed by altname, as before.
 */
export function collapseKrakenTokenizedPairs<
  T extends { altname?: string; base?: string; quote?: string },
>(pairs: Record<string, T>): Record<string, T> {
  const entries = Object.values(pairs)
  const xBases = new Set(entries.map((p) => `${p.base}|${p.quote}`))
  const out: Record<string, T> = {}
  for (const info of entries) {
    const base = info.base || ''
    if (
      base.endsWith('SPV') &&
      xBases.has(`${base.slice(0, -3)}x|${info.quote}`)
    ) {
      continue
    }
    if (info.altname) out[info.altname] = info
  }
  return out
}

/**
 * Kraken tokenized-equity ("xStocks") underlyings that are ETFs / index
 * trackers rather than single-name stocks. Keyed by the base with its trailing
 * `x` stripped (e.g. Kraken base `SPYx` -> `SPY`). Everything tokenized that is
 * NOT in this set is classified `'stock'`. Curated from Kraken's tokenized
 * universe (probed 2026-07-06). Membership only affects the `assetClass` tag
 * surfaced to main-app; it does not gate trading.
 */
const KRAKEN_XSTOCK_ETFS = new Set<string>([
  'SPY',
  'VOO',
  'VTI',
  'VT',
  'VUG',
  'VXUS',
  'QQQ',
  'TQQQ',
  'SOXL',
  'DIA',
  'IWM',
  'IJR',
  'IEMG',
  'SCHF',
  'VGK',
  'EWG',
  'EWQ',
  'EWU',
  'EWY',
  'FEZ',
  'GLD',
  'SLV',
  'PPLT',
  'PALL',
  'GDX',
  'MOO',
  'COPX',
  'URA',
  'NLR',
  'ITA',
  'XLE',
  'XOP',
  'SMH',
  'SOXX',
  'SGOV',
  'JPST',
  'TBLL',
  'JAAA',
  'FLBL',
  'YLDE',
  'BSP',
  'BITX',
])

// Interval mapping for Kraken spot lives in `./candles`
// (`krakenSpotCandleSource`). It used to be a bare `interval -> minutes` map
// here, which read like a capability map but was only a unit conversion: three
// of its eleven entries (3m/2h/8h -> 3/120/480) are values /0/public/OHLC
// rejects outright. See bug #709.

/**
 * Singleton class to manage Kraken symbol mappings
 * Maps between our symbol format (BTC-USDT) and Kraken's format (XXBTZUSD)
 */
class KrakenSymbolMapper {
  private static spotInstance: KrakenSymbolMapper
  private static usdmInstance: KrakenSymbolMapper

  static getSpotInstance() {
    if (!KrakenSymbolMapper.spotInstance) {
      KrakenSymbolMapper.spotInstance = new KrakenSymbolMapper('spot')
    }
    return KrakenSymbolMapper.spotInstance
  }

  static getUsdmInstance() {
    if (!KrakenSymbolMapper.usdmInstance) {
      KrakenSymbolMapper.usdmInstance = new KrakenSymbolMapper('usdm')
    }
    return KrakenSymbolMapper.usdmInstance
  }

  private ourSymbolToKraken: Map<string, string> = new Map()
  private krakenToOurSymbol: Map<string, string> = new Map()
  private krakenAssetToActual: Map<string, string> = new Map() // For spot: XXBT -> XBT, ZUSD -> USD
  // Our-symbols (e.g. "AAPLx-USD") that are Kraken tokenized-equity ("xStocks")
  // pairs. These require the `asset_class: 'tokenized_asset'` param on every
  // per-pair Kraken call. Replace-set on each getAllExchangeInfo (spot only).
  private tokenizedSymbols: Set<string> = new Set()
  private unmappedWarned: Set<string> = new Set()
  // Asset names already warned about by getActualAssetName — once per asset
  // per process, so a hot path (fees, balances) cannot flood the log.
  private unmappedAssetWarned: Set<string> = new Set()
  private isInitialized = false
  private marketType: 'spot' | 'usdm'

  private constructor(marketType: 'spot' | 'usdm') {
    this.marketType = marketType
  }

  /**
   * Update asset name mappings (spot only)
   * @param assets Record of Kraken asset name to asset info
   */
  updateAssets(assets: Record<string, { altname: string }>) {
    this.krakenAssetToActual.clear()

    for (const [krakenName, info] of Object.entries(assets)) {
      if (info.altname) {
        if (krakenName === 'XXBT' && info.altname === 'XBT') {
          this.krakenAssetToActual.set(krakenName, 'BTC') // Special case for Bitcoin
        } else if (info.altname === 'XDG') {
          this.krakenAssetToActual.set(krakenName, 'DOGE') // Special case for Dogecoin
        } else {
          this.krakenAssetToActual.set(krakenName, info.altname)
        }
      }
    }
  }

  /**
   * Convert Kraken asset name to actual name
   * @param krakenAsset Kraken asset name (e.g., "XXBT", "ZUSD")
   * @returns Actual asset name (e.g., "XBT", "USD")
   */
  getActualAssetName(krakenAsset: string): string {
    const actualName = this.krakenAssetToActual.get(krakenAsset)
    if (actualName) {
      return actualName
    }

    // Fallback to basic conversion if not in map
    if (!this.unmappedAssetWarned.has(krakenAsset)) {
      this.unmappedAssetWarned.add(krakenAsset)
      Logger.warn(
        `Kraken ${this.marketType}: Asset ${krakenAsset} not found in map, using fallback`,
      )
    }
    return krakenAsset
  }

  /**
   * Update symbol maps from exchange info
   * @param infos Array of exchange info with pair (our format) and code (Kraken format)
   */
  updateMaps(infos: Array<{ pair: string; code: string; aliases?: string[] }>) {
    this.ourSymbolToKraken.clear()
    this.krakenToOurSymbol.clear()

    for (const info of infos) {
      if (info.pair && info.code) {
        this.ourSymbolToKraken.set(info.pair, info.code)
        this.krakenToOurSymbol.set(info.code, info.pair)
      }
    }
    // Kraken spot order rows name the pair by its altname (`ZECEUR`,
    // `XBTUSD`), not by the AssetPairs key (`XZECZEUR`, `XXBTZUSD`). Index the
    // other spellings too; a real key always wins over an alias.
    for (const info of infos) {
      if (!info.pair || !info.code) continue
      for (const alias of info.aliases || []) {
        if (alias && !this.krakenToOurSymbol.has(alias)) {
          this.krakenToOurSymbol.set(alias, info.pair)
        }
      }
    }
    this.unmappedWarned.clear()

    this.isInitialized = true
  }

  /**
   * Record which our-symbols are Kraken tokenized-equity ("xStocks") pairs.
   * Replace-set: called on each spot getAllExchangeInfo.
   * @param ourSymbols Our-format symbols (e.g. "AAPLx-USD")
   */
  setTokenized(ourSymbols: string[]) {
    this.tokenizedSymbols = new Set(ourSymbols)
  }

  /**
   * Whether an our-symbol is a Kraken tokenized-equity pair (needs the
   * `asset_class: 'tokenized_asset'` param on per-pair Kraken calls).
   * @param ourSymbol Symbol in our format (e.g. "AAPLx-USD")
   */
  isTokenized(ourSymbol: string): boolean {
    return this.tokenizedSymbols.has(ourSymbol)
  }

  /**
   * Convert our symbol format to Kraken's format
   * @param ourSymbol Symbol in our format (e.g., "BTC-USDT")
   * @returns Symbol in Kraken format (e.g., "XXBTZUSD")
   */
  async toKrakenSymbol(ourSymbol: string): Promise<string> {
    // Defensive: an undefined/empty symbol used to reach `.replace()` below and
    // throw a bare TypeError that got mislabeled as a "Kraken API error".
    if (!ourSymbol) {
      return ''
    }
    if (!this.isInitialized) {
      return await new Promise((resolve) => {
        setTimeout(() => {
          resolve(this.toKrakenSymbol(ourSymbol))
        }, 500)
      })
    }
    const krakenSymbol = this.ourSymbolToKraken.get(ourSymbol)
    if (krakenSymbol) {
      return krakenSymbol
    }

    // The futures map holds listed contracts only. A removed one can still hold
    // a position, and Kraken spells every perpetual this way (spec 077).
    const [base, quote] = ourSymbol.split('-')
    if (this.marketType === 'usdm' && quote) {
      return `PF_${base === 'BTC' ? 'XBT' : base}${quote}`.toUpperCase()
    }

    return ourSymbol.replace('-', '').replace('BTC', 'XXBT')
  }

  /**
   * Convert Kraken's symbol format to our format
   * @param krakenSymbol Symbol in Kraken format (e.g., "XXBTZUSD")
   * @returns Symbol in our format (e.g., "BTC-USDT")
   */
  async toOurSymbol(krakenSymbol: string): Promise<string> {
    // Defensive: guard the `.replace()` below against undefined/empty input.
    if (!krakenSymbol) {
      return ''
    }
    if (!this.isInitialized) {
      return await new Promise((resolve) => {
        setTimeout(() => {
          resolve(this.toOurSymbol(krakenSymbol))
        }, 500)
      })
    }
    const ourSymbol = this.krakenToOurSymbol.get(krakenSymbol)
    if (ourSymbol) {
      return ourSymbol
    }
    if (krakenSymbol === 'XBT:USD') {
      return 'BTC-USD'
    }

    // No guessing: stripping X/Z prefixes by string rule produced symbols
    // that exist nowhere (`ZECEUR` -> `ECEUR`). Return Kraken's spelling
    // unchanged and say so once per symbol.
    if (!this.unmappedWarned.has(krakenSymbol)) {
      this.unmappedWarned.add(krakenSymbol)
      Logger.warn(
        `Kraken ${this.marketType}: symbol ${krakenSymbol} not found in map, returning it unchanged`,
      )
    }
    return krakenSymbol
  }

  getIsInitialized(): boolean {
    return this.isInitialized
  }
}

/**
 * Process-wide cache of the last CONFIRMED Kraken Futures leverage-preference
 * state, keyed by account + Kraken symbol.
 *
 * Kraken applies leverage/margin as a persistent per-symbol account setting, but
 * the bot engine re-sends it (changeMarginType + changeLeverage, both of which hit
 * `/derivatives/api/v3/leveragepreferences`) on every deal open. A multi-pair
 * futures bot therefore sprays setLeverageSettings across many symbols in a short
 * window and blows Kraken's rate budget -> HTTP 429 `apiLimitExceeded`, which also
 * blocks the actual order that follows.
 *
 * Exchange instances are created fresh per HTTP request (see
 * exchange.service.getExchange), so an instance field would never survive between
 * calls — this MUST live at module scope to actually dedupe. We skip the API call
 * when the desired state already matches the last confirmed one, and only ever
 * write the cache on confirmed success. A TTL bounds staleness (e.g. if the user
 * changes leverage on Kraken directly) so it self-heals.
 */
type KrakenLeveragePref = 'cross' | number // number => isolated maxLeverage
const krakenLeveragePrefCache = new Map<
  string,
  { pref: KrakenLeveragePref; ts: number }
>()
const KRAKEN_LEVERAGE_PREF_TTL = 30 * 60 * 1000 // 30 min safety re-sync

// djb2 hash so we key on the account without retaining raw API secrets in a
// long-lived module map.
function hashKrakenKey(key: string | undefined): string {
  let h = 5381
  const k = key ?? ''
  for (let i = 0; i < k.length; i++) h = ((h << 5) + h + k.charCodeAt(i)) | 0
  return (h >>> 0).toString(36)
}

function krakenLeveragePrefKey(
  apiKey: string | undefined,
  krakenSymbol: string,
): string {
  return `${hashKrakenKey(apiKey)}:${krakenSymbol}`
}

function krakenLeveragePrefMatches(
  cacheKey: string,
  pref: KrakenLeveragePref,
): boolean {
  const cached = krakenLeveragePrefCache.get(cacheKey)
  return (
    !!cached &&
    cached.pref === pref &&
    Date.now() - cached.ts < KRAKEN_LEVERAGE_PREF_TTL
  )
}

/**
 * The account's own rate per pair, from the PRIVATE `TradeVolume` endpoint.
 *
 * Fees used to come from the PUBLIC `AssetPairs` ladder's first entry — the
 * highest tier, for the lowest volume — so every Kraken user on the platform
 * traded against 0.40% taker / 0.25% maker no matter what they actually pay.
 * That is not cosmetic: main-app grosses a spot base order up by `1 + taker`
 * and sizes take-profits against the same number, so a user on a better tier
 * silently over-buys on entry. Pair-scoped `TradeVolume` answers with the
 * rate the account ACTUALLY pays — Kraken does the tier arithmetic, and a
 * negotiated rate (which exists on no public ladder) comes back the same way.
 * Cached briefly so the hourly sweep and per-pair callers don't re-ask.
 */
type KrakenAccountFees = {
  /** The account's own rate for the asked pair — already a fraction, straight
   *  from Kraken (volume tier or negotiated alike). Null when unanswerable. */
  taker: number | null
  maker: number | null
}
/** Keyed `<key fingerprint>:<pair|*>`; the raw API key is never stored. */
const krakenTradeVolumeCache = new Map<
  string,
  KrakenAccountFees & { ts: number }
>()
const KRAKEN_TRADE_VOLUME_TTL = 10 * 60 * 1000
const KRAKEN_ACCOUNT_FEES_UNKNOWN: KrakenAccountFees = {
  taker: null,
  maker: null,
}

/**
 * Per-pair account rates from PAIR-SCOPED `TradeVolume` calls, per API key —
 * the bulk-sweep counterpart of `getAccountFees`. Kraken only reveals what an
 * account actually pays when asked about specific pairs (`fees` / `fees_maker`
 * maps in a pair-scoped response), and that answer covers volume tiers and
 * negotiated rates alike. Live example that forced this: an account with ~5k
 * EUR of 30-day volume paying a negotiated 0.10% taker / 0.00% maker — no
 * volume-derived placement can ever produce that.
 */
const krakenPairFeeMapCache = new Map<
  string,
  {
    map: Map<string, { taker: number | null; maker: number | null }>
    ts: number
  }
>()
/** Pairs per TradeVolume request. ~700 Kraken pairs → ~14 calls per sweep. */
const KRAKEN_TRADE_VOLUME_CHUNK = 50

/**
 * Txids per QueryOrders request. Kraken's documented ceiling is 50 unique ids,
 * and the call costs one REST token regardless of how many it carries.
 */
const KRAKEN_QUERY_ORDERS_MAX = 50

/**
 * Unique ids per `CancelOrderBatch` request — Kraken's documented ceiling, and
 * the same number as {@link KRAKEN_QUERY_ORDERS_MAX}, which is why one chunk
 * size serves the read and the cancel that follows it.
 */
const KRAKEN_CANCEL_BATCH_MAX = 50

/**
 * Orders per `AddOrderBatch` request. Kraken's documented minimum and maximum,
 * both enforced by the venue: it rejects a batch of 1 as well as a batch of 16,
 * and validates the WHOLE batch before submitting any of it.
 */
const KRAKEN_ADD_BATCH_MIN = 2
const KRAKEN_ADD_BATCH_MAX = 15

/**
 * The QueryOrders row fields this file reads. Kraken's payload carries far
 * more; naming only these keeps the batch paths honest about what they depend
 * on. `opentm` is the venue's own open timestamp in SECONDS since the epoch —
 * the only thing that makes an age-scaled cancel cost computable, and present
 * on every open/closed row in `@siebly/kraken-api`'s `SpotOpenOrder`.
 */
type KrakenSpotOrderRow = {
  descr?: {
    pair?: string
    price?: string
    ordertype?: string
    type?: string
  }
  fee?: string
  oflags?: string
  price?: string
  vol?: string
  vol_exec?: string
  status?: string
  opentm?: number
  closetm?: number
}

/**
 * The Kraken spot order statuses a cancel can still act on. `closed`,
 * `canceled` and `expired` are terminal, and an order in one of them is
 * deliberately left OUT of a bulk cancel: sending it wastes a slot and its
 * semantics (a fill that raced the cancel, an id the venue no longer knows)
 * belong to the per-order path, which has the unknown-order ladder for exactly
 * that.
 */
const KRAKEN_CANCELLABLE_STATUSES = new Set(['open', 'pending'])

/**
 * Kraken's ceiling on the FREE-TEXT form of `cl_ord_id`, in characters.
 *
 * Kraken accepts a client order id as a long UUID (8-4-4-4-12 hex), a short
 * UUID (32 hex, no dashes), or "free format ascii text up to 18 characters".
 * Only the last one can carry an id we chose, so this length is what separates
 * an id that can be sent verbatim from one that has to be encoded — and it is
 * the same budget main-app generates Kraken spot ids inside
 * (`main-app core/src/bot/main.ts` `KRAKEN_CL_ORD_ID_MAX_LENGTH`, spec 010).
 */
const KRAKEN_FREE_TEXT_CL_ORD_ID_MAX = 18

/**
 * How many times `checkLimits` will wait and re-ask the budget before letting
 * the call through anyway. Each wait is the limiter's own estimate of when the
 * counter admits it, so the normal case resolves on the first retry; the
 * ceiling exists so a saturated account cannot hold a connector slot open
 * indefinitely.
 */
const KRAKEN_LIMIT_WAIT_ATTEMPTS = 3

/**
 * Last time an avg-fill-price lookup failure was logged, per
 * `<key fingerprint>:<class>`. A key that lacks the permission fails on EVERY
 * filled order, so logging each one would bury the signal it is meant to raise;
 * a key that hits a 429 recovers by itself and does not deserve a line at all
 * beyond the first. Process-local and unbounded only in the number of API keys
 * this instance serves, which is already bounded by the connection pool.
 */
const krakenAvgPriceFailureLog = new Map<string, number>()
const KRAKEN_AVG_PRICE_LOG_TTL = 60 * 60 * 1000

/**
 * How long after Kraken Futures logs an `OrderPlaced` we still accept that
 * event as evidence the order is resting, when `getOrderStatus` has not caught
 * up and reports the id as unknown.
 *
 * Beyond this the two answers stop being a race and start being a
 * contradiction, and `getOrderStatus` — the live open-orders view — is the one
 * that is actually about *now*. Erring the same way as main-app's
 * `noteOrderNotFound` age floor: a venue that says "unknown id" about an order
 * placed moments ago is describing its own propagation lag, and calling that a
 * phantom would force-cancel an order about to appear on the book. 60s is far
 * beyond any propagation delay observed on this venue and far short of the
 * hours a real phantom persists.
 */
const KRAKEN_ORDER_PLACED_PROPAGATION_MS = 60 * 1000

/** One order's state as recorded by a Kraken Futures order-history event. */
export type KrakenHistoryOrderState = {
  kind: 'placed' | 'updated' | 'cancelled' | 'rejected'
  timestamp: number
  order: any
}

/**
 * The LATEST state Kraken's order history records for one client order id.
 *
 * `getOrderEvents` holds one event per change: `OrderPlaced` (a snapshot at
 * placement), `OrderUpdated` (`newOrder` after each fill or edit),
 * `OrderCancelled`, `OrderRejected`. Reading the first `OrderPlaced` match —
 * as this used to — reports what the order looked like the instant it was
 * accepted. For a MARKET order that is the slice executed on placement, e.g.
 * 0.0042 of 0.1362, while the rest filled milliseconds later: the order was
 * relayed as PARTIALLY_FILLED at a fraction of its size forever, the deal sat
 * in start, and the real position was left on the venue untracked.
 *
 * Latest by event timestamp wins; at equal timestamps a terminal event beats
 * an update, which beats the placement snapshot. Pure — no network.
 */
export function krakenLatestHistoryState(
  elements: any[],
  clientOrderId: string,
): KrakenHistoryOrderState | null {
  const rank = { placed: 0, updated: 1, cancelled: 2, rejected: 2 }
  let best: KrakenHistoryOrderState | null = null
  for (const e of elements ?? []) {
    const ev = e?.event
    if (!ev) continue
    const candidates: [KrakenHistoryOrderState['kind'], any][] = [
      ['placed', ev.OrderPlaced?.order],
      ['updated', ev.OrderUpdated?.newOrder],
      ['cancelled', ev.OrderCancelled?.order],
      ['rejected', ev.OrderRejected?.order],
    ]
    for (const [kind, order] of candidates) {
      if (!order || order.clientId !== clientOrderId) continue
      const timestamp = +(e.timestamp || 0)
      if (
        !best ||
        timestamp > best.timestamp ||
        (timestamp === best.timestamp && rank[kind] > rank[best.kind])
      ) {
        best = { kind, timestamp, order }
      }
    }
  }
  return best
}

/**
 * A Kraken Futures time field → epoch ms, or undefined when Kraken gave none.
 *
 * `getOrderStatus` returns ISO strings (`timestamp`, `lastUpdateTimestamp`);
 * `getOrderEvents` returns epoch ms. Callers pass the result as `updateTime` /
 * `transactTime` so `futures_convertOrder` only falls back to `Date.now()` when
 * the venue really said nothing — a `Date.now()` stand-in reads every old fill
 * as brand new to anything comparing that time (spec 046). Pure.
 */
export function krakenFuturesTimeMs(v: unknown): number | undefined {
  if (v === undefined || v === null || v === '') return undefined
  const n =
    typeof v === 'number'
      ? v
      : /^\d+$/.test(String(v))
        ? Number(v)
        : Date.parse(String(v))
  return Number.isFinite(n) && n > 0 ? n : undefined
}

/**
 * A Kraken spot QueryOrders / OpenOrders / ClosedOrders row's own times ->
 * `convertOrder`'s `transactTime` / `updateTime`, in epoch ms. Kraken gives
 * `opentm` / `closetm` in fractional SECONDS. `updateTime` is when the order
 * closed (filled, cancelled, expired), else `lastupdated` when the venue sends
 * one; an open row with neither is left undefined so `convertOrder` falls back
 * to `Date.now()` as before. Without this every lookup said "this order last
 * changed the instant you asked", and an old fill read as brand new to anything
 * comparing that time (spec 047). Pure.
 */
export function krakenSpotOrderTimes(row: {
  opentm?: unknown
  closetm?: unknown
  lastupdated?: unknown
}): { transactTime?: number; updateTime?: number } {
  const ms = (v: unknown) => {
    const n = Number(v)
    return v !== null && v !== '' && Number.isFinite(n) && n > 0
      ? Math.round(n * 1000)
      : undefined
  }
  return {
    transactTime: ms(row?.opentm),
    updateTime: ms(row?.closetm) ?? ms(row?.lastupdated),
  }
}

/**
 * Does this failure mean "this key will never be allowed to read fills", as
 * opposed to "try again later"?
 *
 * Kraken Futures answers a key that lacks the query-trades/history permission
 * with `{result:'error', error:'authenticationError'}` at HTTP 200 — an
 * application-layer refusal that looks nothing like a transport error — and the
 * history API family refuses with a transport 401. Neither ever recovers on
 * retry, so both must be visible; rate limits and 5xx must not be.
 */
export function isKrakenPermanentAuthFailure(reason: string): boolean {
  const r = reason.toLowerCase()
  return (
    r.includes('authenticationerror') ||
    r.includes('status code 401') ||
    r.includes('status code 403') ||
    r.includes('unauthorized') ||
    r.includes('insufficient permission')
  )
}

/** Most candles one futures call returns: the OLDEST ones of the range. */
const FUTURES_CANDLE_PAGE_SIZE = 2000

const MINUTE_MS = 60 * 1000

/**
 * The widths Kraken futures refuse, and the one each is merged from (spec 070).
 * `1M` is not even refused: it is read as `1m`.
 */
const futuresMergedFrom: Partial<
  Record<
    ExchangeIntervals,
    { base: ExchangeIntervals; step: number; baseStep: number }
  >
> = {
  [ExchangeIntervals.threeM]: {
    base: ExchangeIntervals.oneM,
    step: 3 * MINUTE_MS,
    baseStep: MINUTE_MS,
  },
  [ExchangeIntervals.twoH]: {
    base: ExchangeIntervals.oneH,
    step: 120 * MINUTE_MS,
    baseStep: 60 * MINUTE_MS,
  },
  [ExchangeIntervals.sixH]: {
    base: ExchangeIntervals.oneH,
    step: 360 * MINUTE_MS,
    baseStep: 60 * MINUTE_MS,
  },
  [ExchangeIntervals.eightH]: {
    base: ExchangeIntervals.fourH,
    step: 480 * MINUTE_MS,
    baseStep: 240 * MINUTE_MS,
  },
  [ExchangeIntervals.threeD]: {
    base: ExchangeIntervals.oneD,
    step: 4320 * MINUTE_MS,
    baseStep: 1440 * MINUTE_MS,
  },
  [ExchangeIntervals.oneMonth]: {
    base: ExchangeIntervals.oneD,
    step: MONTH_STEP_MS,
    baseStep: 1440 * MINUTE_MS,
  },
}

class KrakenExchange extends AbstractExchange implements Exchange {
  /** Kraken Spot client */
  protected spotClient?: SpotClient
  /** Kraken Derivatives/Futures client */
  protected derivativesClient?: DerivativesClient
  /** Retry count. Default 10 */
  private retry: number
  /** Array of error codes, after which retry attempt is executed */
  private retryErrors: string[]
  protected futures?: Futures
  /** Symbol mapper for converting between our format and Kraken's format */
  private symbolMapper: KrakenSymbolMapper
  /**
   * Kraken API Partner ID (IIBAN), sent as `broker` on order placement. Kraken
   * only accepts the exact IIBAN, spaces included (`AAAA BBBB CCCC DDDD`).
   */
  protected broker?: string

  constructor(
    futures: Futures,
    key: string,
    secret: string,
    _passphrase?: string,
    _environment?: string,
    _keysType?: unknown,
    _okxSource?: string,
    code?: string,
    _bybitHost?: unknown,
    _subaccount?: boolean,
  ) {
    super({ key, secret })

    const broker = code?.trim().replace(/\s+/g, ' ').toUpperCase()
    this.broker =
      broker && /^[A-Z0-9]{4}( [A-Z0-9]{4}){3}$/.test(broker)
        ? broker
        : undefined

    const isDemo = process.env.KRAKEN_ENV === 'demo'

    const spotOptions = {
      apiKey: this.key ?? '',
      apiSecret: this.secret ?? '',
    }

    const derivativesOptions = {
      apiKey: this.key ?? '',
      apiSecret: this.secret ?? '',
      testnet: isDemo,
    }

    this.futures = futures === Futures.null ? this.futures : futures

    // Initialize appropriate client based on futures type
    if (this.usdm) {
      this.derivativesClient = new DerivativesClient(derivativesOptions)
      this.symbolMapper = KrakenSymbolMapper.getUsdmInstance()
    } else {
      this.spotClient = new SpotClient(spotOptions)
      this.symbolMapper = KrakenSymbolMapper.getSpotInstance()
    }

    this.retry = 10
    this.retryErrors = [
      'EAPI:Rate limit exceeded',
      // Kraken *Futures* returns a different rate-limit shape than spot:
      // { result: 'error', error: 'apiLimitExceeded', httpStatus: 429 }. The spot
      // string above never matches it, so futures 429s used to be thrown straight
      // through (surfacing to users as an uncategorized `apiLimitExceeded`). Retry
      // it with the same exponential backoff.
      'apiLimitExceeded',
      'EService:Timeout',
      'EService:Unavailable',
      'EService:Busy',
      'EGeneral:Temporary lockout',
      // Kraken's *public* (per-IP) rate limit. Unlike the private counter it is
      // delivered as HTTP **200** with the code in the body
      // (`{"error":["EGeneral:Too many requests"],"httpStatus":200}`), so neither
      // the spot/futures strings above nor the numeric httpStatus entries below
      // ever matched it — public `/public/OHLC` rejections were thrown straight
      // through with no backoff at all, and the archive backfiller simply
      // re-requested, so the egress fleet hammered Kraken continuously
      // (nearly every error line on an affected node, with 0 retries logged).
      'EGeneral:Too many requests',
      // Nonce collisions (spot `EAPI:Invalid nonce`; futures lowercase
      // `invalid nonce` / `duplicate nonce`) are pre-execution rejections — the
      // order/cancel never reached the matching engine — so re-signing with a
      // fresh, higher nonce is safe. Combo-bot Kraken legs hit this the same way
      // Hyperliquid does; retry self-heals it instead of alerting the user.
      'EAPI:Invalid nonce',
      'invalid nonce',
      'duplicate nonce',
      '500',
      '502',
      '503',
      '504',
      '520',
      '521',
      '522',
    ]

    // Initialize symbol maps in background
    this.initializeSymbolMaps()
  }

  /**
   * Initialize symbol maps by fetching exchange info
   * This runs in the background and doesn't block construction
   */
  private async initializeSymbolMaps() {
    if (!this.symbolMapper.getIsInitialized()) {
      try {
        await this.getAllExchangeInfo()
      } catch (error) {
        Logger.warn(
          `Failed to initialize Kraken symbol maps: ${error.message}. Maps will be populated on first getAllExchangeInfo call.`,
        )
      }
    }
  }

  get usdm() {
    return this.futures === Futures.usdm
  }

  private errorClient(timeProfile: TimeProfile) {
    return this.returnBad(timeProfile)(new Error('Client not initialized'))
  }

  /**
   * Handle Kraken API errors with retry logic
   *
   * Call sites MUST pass the wrapped method's full argument list (ending with
   * the timeProfile) — the retry re-invokes `cb.call(this, ...args)` verbatim.
   * Passing only the timeProfile makes the retry call the method with the
   * TimeProfile object in the first parameter slot (e.g. as `symbol`), which
   * surfaced as "ourSymbol.replace is not a function" 500s.
   */
  private handleKrakenErrors<T>(
    cb: (...args: any[]) => Promise<T>,
    ...args: any[]
  ) {
    return async (e: Error): Promise<any> => {
      const errorObj = e as any
      const timeProfile: TimeProfile = args[args.length - 1]

      // Extract error information from different possible locations
      const httpStatus = errorObj.code || errorObj.response?.status || ''
      const errorBody = errorObj.body
      const errorResponse = errorObj.response
      // The arguments the wrapped method was actually called with, minus the
      // trailing TimeProfile. NOT `errorObj.requestParams`: that is set only by
      // @siebly/kraken-api's `parseException`, i.e. only when the SPOT client
      // gets an HTTP-level failure. The futures path throws plain `Error`s
      // raised by this file (e.g. `new Error(result.sendStatus.status)` ->
      // "wouldNotReducePosition"), which carry no `requestParams`, so the log
      // below rendered `openOrder called with params: {}` for every futures
      // rejection — hiding the symbol/side/size needed to diagnose them.
      // `args` is always present, is the caller-meaningful input, and (unlike
      // the spot `requestParams`) never contains signed API-Key/API-Sign
      // headers. See bug #310.
      //
      // Both this and `errorDetails` still go through `safeStringify`: the
      // thrown object DOES carry live credentials (`requestParams.options
      // .headers['API-Key'|'API-Sign']`, stapled on by @siebly/kraken-api's
      // `parseException`), so any future edit that widens what gets logged
      // here must not be able to put them in a pm2 log line.
      const calledWithArgs = args.slice(0, -1)

      // Kraken API errors are in body.error or body.errors array
      let actualError: string
      let errorDetails: any = {}

      if (errorBody?.errors && Array.isArray(errorBody.errors)) {
        // Kraken Futures API error format with errors array
        const errors = errorBody.errors.map(
          (e: any) => `[${e.code}] ${e.message}`,
        )
        actualError = errors.join(', ')
        errorDetails = {
          status: errorBody.status,
          result: errorBody.result,
          errors: errorBody.errors,
          serverTime: errorBody.serverTime,
          httpStatus,
        }
      } else if (errorBody?.error) {
        // Kraken Futures API error format with single error
        actualError = errorBody.error
        errorDetails = {
          result: errorBody.result,
          error: errorBody.error,
          serverTime: errorBody.serverTime,
          httpStatus,
          ...(errorBody.errorCode && { errorCode: errorBody.errorCode }),
          ...(errorBody.message && { message: errorBody.message }),
        }
      } else if (errorResponse?.data) {
        // Alternative error format
        actualError =
          errorResponse.data.error || errorResponse.data.message || e.message
        errorDetails = errorResponse.data
      } else {
        // Fallback to basic error message
        actualError = e.message
        errorDetails = { message: e.message, httpStatus }
      }

      // The nonce the rejected request carried. Kraken scopes nonces per API
      // key, so `EAPI:Invalid nonce` is the one error class you cannot diagnose
      // from the message alone — a duplicate nonce and an out-of-order arrival
      // log identically. Logging the value makes `pid + nonce` across the
      // fleet's logs decide which it was. Spread rather than mutate:
      // `errorDetails` may be a reference to the live response body above.
      // Only the nonce is taken — `requestParams` also carries live API-Key /
      // API-Sign headers (see the note on `calledWithArgs`).
      const nonce = krakenNonceFromError(errorObj)
      if (nonce) {
        errorDetails = { ...errorDetails, nonce }
      }

      // Distinguish genuine Kraken API rejections from our own JS bugs. A bare
      // TypeError/ReferenceError etc. (no error body/response) is a connector
      // code fault, not something Kraken rejected — logging it as a "Kraken API
      // error" hides it among real exchange rejections.
      const isJsError =
        !errorBody &&
        !errorResponse?.data &&
        (e instanceof TypeError ||
          e instanceof ReferenceError ||
          e instanceof RangeError ||
          e instanceof SyntaxError)

      // Log comprehensive error information including request details
      Logger.error(
        isJsError
          ? `[${httpStatus || 'NO_STATUS'}] Kraken connector error (${e.name}): ${actualError}`
          : `[${httpStatus || 'NO_STATUS'}] Kraken API error: ${actualError}`,
        `Details: ${safeStringify(errorDetails)}, ${cb.name} called with params: ${safeStringify(calledWithArgs)}${
          isJsError ? `, stack: ${e.stack}` : ''
        }`,
      )

      // Check if error is retryable
      const shouldRetry = this.retryErrors.some(
        (code) =>
          actualError.includes(code) ||
          e.message.includes(code) ||
          (httpStatus && String(httpStatus).includes(code)),
      )

      // Rate-limit rejections are the one retryable class where fast, deep
      // retry is counterproductive: every attempt re-costs Kraken's
      // per-account counter (decay only ~0.33–0.5/s), so 10 retries capped at
      // 10s apart amplify a saturation storm instead of riding it out
      // (2026-07-14: ~2.3k logged rate-limit errors fleet-wide in 4h, most of
      // them retry attempts). Give these fewer, slower attempts sized to the
      // counter decay; each retry still re-enters checkLimits, so the local
      // budget accounting is preserved.
      const matches = (codes: string[]) =>
        codes.some(
          (code) => actualError.includes(code) || e.message.includes(code),
        )
      // Per-account (private REST) rate limits — spot and futures spellings.
      const isAccountRateLimit = matches([
        'EAPI:Rate limit exceeded',
        'apiLimitExceeded',
      ])
      // Kraken's public endpoints are limited **per egress IP**, not per account
      // (see exchange-balancer's `publicUrl` routing note). It saturates the same
      // way, so it gets the same slow-retry pacing…
      const isRateLimit =
        isAccountRateLimit || matches(['EGeneral:Too many requests'])
      // …but NOT the adaptive tier drop: a real *account* rate-limit rejection
      // means that account's true Kraken budget is tighter than we assumed, so we
      // drop it to Starter for a cooldown window (no-op unless per-account limits
      // are enabled). An IP-level public rejection says nothing about any
      // account's private budget — attributing it to one would throttle an
      // unrelated account's private throughput for congestion it did not cause.
      if (isAccountRateLimit) {
        if (this.usdm) {
          limitHelper.noteFuturesRateLimited(hashKrakenKey(this.key))
        } else {
          limitHelper.noteRateLimited(hashKrakenKey(this.key))
        }
      }
      // A provider-wide OUTAGE (HTTP 5xx, or Kraken spot's own
      // `EService:Unavailable`/`EService:Busy`) is not an ordinary per-request
      // transient: every caller on every egress node is getting it at the same
      // instant, and it lasts MINUTES, not milliseconds. The generic ladder is
      // sized for a blip — 10 attempts at `min(1000 * 2^n, 10000)` = 74s of
      // retrying and TEN logged error lines per failing call — so it cannot
      // outlast a real outage and buys nothing by trying. Worse, the ramp is
      // per-request state (`timeProfile.attempts`) and resets to zero on every
      // new call, so the poll loop keeps starting fresh 74s ladders and the
      // fleet re-requests at near-full rate into a dead provider.
      // 2026-08-06: Kraken was down 07:01:45Z→07:16:38Z and all six nodes
      // logged ~2,850 `[503] Kraken API error: Service Unavailable` lines
      // (peak 141/min on .111) with in-flight getOrder calls stalling 76–89s.
      // Note the observed message is the HTTP reason phrase `Service
      // Unavailable`, which does NOT substring-match the `EService:Unavailable`
      // code above — it is retryable only via the numeric `'503'` entry — so
      // this class is matched on httpStatus as well as by name.
      // Same treatment as the rate-limit class (bug #181): fewer, paced
      // attempts. Ride out a short blip, then fail fast and let the caller's
      // own loop retry, instead of camping on a dead endpoint.
      const isProviderOutage =
        matches(['EService:Unavailable', 'EService:Busy']) ||
        ['500', '502', '503', '504', '520', '521', '522'].includes(
          String(httpStatus),
        )
      // A LOCKOUT is not a transient to ride out — it is Kraken telling us to
      // stop, and it is the one error class where retrying actively makes the
      // situation worse: Kraken EXTENDS a temporary lockout on further
      // requests, so a ladder converts a fixed penalty into an open-ended one.
      // It was nonetheless on the generic ladder (10 attempts, 1s->10s = ~74s
      // of hammering), and because the ramp is per-request state that resets
      // on every new call, each caller kept starting a fresh one.
      //
      // 2026-08-28 (#543): three episodes drove single order ids 20-90
      // getOrder calls deep — ~15x the caller's own ceiling — because the
      // connector's ladder multiplies with main-app's unknown-order ladder.
      // 740 lockout lines in ~50 minutes, none of them behind a restart or a
      // deploy. Zero attempts is the only depth that cannot extend the
      // penalty; the caller's own loop retries later, by which time the
      // lockout has expired on its own.
      const isLockout = matches(['EGeneral:Temporary lockout'])
      // A nonce rejection happens before execution, so re-signing is safe — but
      // each rejected attempt is also a strike toward the lockout above. The
      // 10-attempt ladder let one burst of out-of-order arrivals put dozens of
      // strikes on a single key. Requests on one key are now signed and sent in
      // order (`inKrakenKeyOrder`), so what is left is rare and a few attempts
      // clear it.
      const isNonce = matches([
        'EAPI:Invalid nonce',
        'invalid nonce',
        'duplicate nonce',
      ])
      // A spot submit whose outcome is unknown was already resolved by lookup
      // (`recoverAmbiguousSpotSubmit`) before reaching here; re-sending it
      // blind could place the order twice.
      const isAmbiguousSubmit =
        cb === this.openOrder &&
        !this.usdm &&
        matches(KrakenExchange.AMBIGUOUS_SUBMIT_ERRORS)
      const maxAttempts =
        isLockout || isAmbiguousSubmit
          ? 0
          : isRateLimit || isProviderOutage || isNonce
            ? 3
            : this.retry

      if (shouldRetry && timeProfile.attempts < maxAttempts) {
        const waitTime = isRateLimit
          ? 30000
          : isProviderOutage
            ? 5000
            : Math.min(1000 * Math.pow(2, timeProfile.attempts), 10000)
        Logger.warn(
          `Retrying after ${waitTime}ms (attempt ${timeProfile.attempts + 1}/${maxAttempts})`,
        )
        await sleep(waitTime)

        timeProfile.attempts++
        return cb.call(this, ...args)
      }

      return this.returnBad(timeProfile)(
        new KrakenError(actualError, String(httpStatus)),
      )
    }
  }

  /**
   * Check rate limits before making API call
   */
  protected async checkLimits(
    method: string,
    symbol?: string,
    timeProfile?: TimeProfile,
    /**
     * Set by the BULK paths only. A batch is one REST call whose
     * matching-engine cost is the caller's to compute (orders in the batch for
     * an add; the summed age-scaled cancel costs for a cancel), so it is
     * charged through `addOrderBatchCall` instead of `addOrderCall`. Everything
     * else about this method — the bounded re-ask loop, the 'queue' profiling —
     * is deliberately shared: a batch call waits for its budget exactly the way
     * a single call does.
     */
    batch?: { type: 'add' | 'cancel'; engineCost: number },
  ): Promise<TimeProfile | undefined> {
    const isOrderMethod = ['submitOrder', 'cancelOrder', 'amendOrder'].includes(
      method,
    )
    // Kraken bills its history endpoints at 2, not 1. `getClosedOrders` is one
    // of them and was absent from this list AND — until now — was reached on a
    // path that never called this function at all (see `getOrder`'s
    // closed-orders fallback), so the busiest Kraken read on the platform was
    // charged nothing while the venue charged double.
    const isHeavyMethod = [
      'getLedgersInfo',
      'getTradesHistory',
      'getClosedOrders',
    ].includes(method)

    if (timeProfile) {
      timeProfile = this.startProfilerTime(timeProfile, 'queue')
    }

    // Per-account budget key: hash of this connection's API key (never the key
    // itself). No-op unless KRAKEN_PER_ACCOUNT_LIMITS is on, in which case the
    // limiter tracks each account's Kraken budget separately — correct only
    // because the balancer routes an account's private calls to one connector
    // instance (KRAKEN_STICKY_ROUTING). With the flag off this is ignored and
    // the legacy global counter is used.
    const accountKey = hashKrakenKey(this.key)

    const charge = async () => {
      // Kraken Futures has its own per-key cost budget (500 per 10s, published
      // per-endpoint costs, public endpoints free) and none of the spot
      // counter/matching-engine model applies to it. See `limit.ts`.
      if (this.usdm) {
        return await limitHelper.addFuturesCall(method, accountKey)
      }
      if (batch && symbol) {
        return await limitHelper.addOrderBatchCall(
          symbol,
          batch.type,
          batch.engineCost,
          accountKey,
        )
      }
      if (isOrderMethod && symbol) {
        const orderType =
          method === 'submitOrder'
            ? 'add'
            : method === 'cancelOrder'
              ? 'cancel'
              : 'amend'
        return await limitHelper.addOrderCall(symbol, orderType, accountKey)
      }
      return await limitHelper.addRestCall(isHeavyMethod, accountKey)
    }

    // Re-ask after waiting, and keep asking until the budget actually admits
    // the call. The limiter does NOT charge a refused call (by design — a
    // parked request is not a sent one), so the previous single
    // `sleep(waitTime)` sent the request having taken no token at all: under
    // load, when every call is being deferred, the local counter stopped
    // counting almost everything while Kraken kept counting all of it. The
    // model was least accurate exactly where it is load-bearing, and it drifted
    // in the direction that produces `EAPI:Rate limit exceeded` with local
    // headroom to spare.
    //
    // Bounded, because this now blocks rather than passes through: the
    // per-account REST bucket refills at 0.33-0.5/s so a legitimate wait is
    // seconds, and anything beyond the ceiling means the account is saturated
    // by something this call cannot outwait. Giving up returns control to the
    // caller's own retry/backoff rather than holding a connector slot open.
    let waitTime = await charge()
    for (
      let attempt = 0;
      waitTime > 0 && attempt < KRAKEN_LIMIT_WAIT_ATTEMPTS;
      attempt++
    ) {
      await sleep(waitTime)
      waitTime = await charge()
    }

    if (timeProfile) {
      timeProfile = this.endProfilerTime(timeProfile, 'queue')
      return timeProfile
    }
    return undefined
  }

  getUsage() {
    return limitHelper.getUsage()
  }

  override returnGood<T>(
    timeProfile: TimeProfile,
    usage = limitHelper.getUsage(),
  ) {
    return (r: T) => ({
      status: StatusEnum.ok as StatusEnum.ok,
      data: r,
      reason: null,
      usage,
      timeProfile: { ...timeProfile, outcomingTime: +new Date() },
    })
  }

  override returnBad(timeProfile: TimeProfile, usage = limitHelper.getUsage()) {
    return (e: Error) => ({
      status: StatusEnum.notok as StatusEnum.notok,
      reason: e.message,
      data: null,
      usage,
      timeProfile: { ...timeProfile, outcomingTime: +new Date() },
    })
  }

  /**
   * Map Kraken order status to common format
   */
  private mapOrderStatus(status: string): OrderStatusType {
    const statusMap: Record<string, OrderStatusType> = {
      pending: 'NEW',
      open: 'NEW',
      closed: 'FILLED',
      canceled: 'CANCELED',
      cancelled: 'CANCELED',
      expired: 'CANCELED',
      filled: 'FILLED',
      'partially filled': 'PARTIALLY_FILLED',
      FULLY_EXECUTED: 'FILLED',
      REJECTED: 'CANCELED',
      // Kraken Futures raw statuses (getOrderStatus / getOpenOrders) — without
      // these a resting-but-(partially)filled order fell through to NEW (#4924).
      entered_book: 'NEW',
      untouched: 'NEW',
      partiallyfilled: 'PARTIALLY_FILLED',
      fullyexecuted: 'FILLED',
      // Idempotent on our own canonical value so a status we derived from fills
      // survives the re-map inside futures_convertOrder (also repairs the
      // getOrderEvents fallback, which already passes PARTIALLY_FILLED here).
      partially_filled: 'PARTIALLY_FILLED',
    }

    return statusMap[status.toLowerCase()] || statusMap[status] || 'NEW'
  }

  /**
   * Derive the canonical status of a Kraken Futures order from its fill amounts.
   * Kraken reports a resting order that is partially or fully filled with a raw
   * status of ENTERED_BOOK / partiallyFilled / untouched (getOrderStatus &
   * getOpenOrders), so the raw status alone never yields PARTIALLY_FILLED/FILLED
   * — main-app then keys off status, misses the fill and re-buys the same size
   * (forum #4924). Mirror the getOrderEvents path: a terminal cancel/reject
   * wins, otherwise derive from executed vs original quantity.
   */
  private futures_deriveOrderStatus(
    rawStatus: string,
    executedQty: number,
    origQty: number,
  ): OrderStatusType {
    const mapped = this.mapOrderStatus(rawStatus)
    if (mapped === 'CANCELED') return 'CANCELED'
    if (executedQty > 0) {
      return executedQty >= origQty && origQty > 0
        ? 'FILLED'
        : 'PARTIALLY_FILLED'
    }
    return mapped
  }

  /**
   * Original size of the order in a `/orders/status` element. While the order
   * is live its `quantity` is what is still OPEN, like `qty` on the
   * `open_orders` stream, so the size is filled + open. Read as the size
   * itself, a first fill at least as large as the rest looked like a full one.
   * A finished order has nothing open, so its two amounts are never added up.
   */
  private futures_orderStatusSize(
    rawStatus: string,
    quantity: number,
    filled: number,
  ): number {
    const mapped = this.mapOrderStatus(rawStatus)
    if (mapped === 'CANCELED') return quantity
    if (mapped === 'FILLED') return Math.max(quantity, filled)
    return round(quantity + filled, 10)
  }

  /**
   * Does this `/orders/status` element actually describe an order Kraken has?
   *
   * `getOrderStatus` answers about orders that are open, or were filled or
   * cancelled in the last 5 seconds — and it returns an ELEMENT even for an id
   * outside that window, carrying no usable `status` (absent, or a not-found
   * marker) and often an `error`. That element is "we do not know this order",
   * not a snapshot of it.
   *
   * The caller used to feed it through as `orderInfo.status || 'NEW'`, which
   * turns "we do not know" into the one answer that means the opposite: NEW =
   * resting on the book. Bug #366 is what that costs. A Kraken Futures grid
   * order (`GRID-RO-1w23…` / `a26e32f1-…`) was gone from the venue, so every
   * cancel came back `notFound` -> `Unknown order`, and main-app's
   * `_handleUnknownOrder` then re-read it here and was told NEW. Because that
   * is a SUCCESSFUL read, main-app cleared its `canceledMap` retry counter on
   * each pass, so the 5-attempt force-cancel that exists for exactly this case
   * could never be reached — the order sat at NEW in Mongo from 2026-08-05
   * while the bot re-attempted the cancel ~4x/day indefinitely, holding a dead
   * grid level.
   *
   * So: only a status Kraken documents for a real order is evidence about that
   * order. Anything else falls through to the getOrderEvents lookup, which
   * either resolves the true outcome or fails and lets the caller reconcile —
   * the path already proven in production on `CMB-GR-…` orders, which reach
   * "Order not found in history" and then main-app's force-cancel.
   *
   * Deliberately NOT relaxed into `mapOrderStatus`'s unknown -> NEW default:
   * that default is shared with the spot paths and is not in evidence here.
   *
   * Pure — no network.
   */
  futures_isKnownOrderStatus(status?: string): boolean {
    return [
      'ENTERED_BOOK',
      'FULLY_EXECUTED',
      'REJECTED',
      'CANCELLED',
      'TRIGGER_PLACED',
      'TRIGGER_ACTIVATION_FAILURE',
    ].includes(`${status ?? ''}`.toUpperCase())
  }

  /**
   * Size-weighted average execution price from a batch of Kraken order events.
   *
   * Kraken attaches `EXECUTION` events — each carrying an exact `price` and
   * `amount` — to the responses for submitting, editing and cancelling an
   * order. That is the venue stating what it actually filled, in the same
   * round trip, for free. It is the ONLY execution-price source here that
   * needs no second call and no extra permission, which matters because the
   * `/fills` endpoint needs both.
   *
   * Returns `executedQty: 0` and no price when the batch carries no execution
   * (e.g. a limit order that only rested), so callers can tell "nothing filled
   * in this batch" from "filled at price X". Pure — no network.
   */
  futures_readExecutionPrice(events?: FuturesOrderEvent[]): {
    executedQty: number
    avgPrice?: number
  } {
    const executions = (events ?? []).filter(
      (e): e is Extract<FuturesOrderEvent, { type: 'EXECUTION' }> =>
        e.type === 'EXECUTION' && 'amount' in e,
    )
    const executedQty = executions.reduce((acc, e) => acc + (e.amount || 0), 0)
    if (executedQty <= 0) {
      return { executedQty: 0 }
    }
    return {
      executedQty,
      avgPrice:
        executions.reduce(
          (acc, e) => acc + (e.price || 0) * (e.amount || 0),
          0,
        ) / executedQty,
    }
  }

  /**
   * Read what Kraken says actually happened to a cancelled order.
   *
   * Kraken answers a cancel with `cancelStatus.status`:
   * `'cancelled' | 'filled' | 'notFound'`. This used to be ignored in favour of
   * a hardcoded `CANCELED` with no executed quantity — so a cancel that raced a
   * fill reported the order as dead while the position stayed on the venue,
   * leaving an untracked position with no TP and no SL and a deal short by the
   * filled size. It also discarded PARTIAL fills on genuine cancels, and
   * asserted a side/price it had never read.
   *
   * `unknown` means "do not claim to know": either Kraken could not find the
   * order, or it says the order executed but gave us nothing to size the fill
   * with. Both must reach the caller's unknown-order path so the real order is
   * re-fetched, because inventing a quantity here would book a phantom fill.
   *
   * Pure — no network. Exercised by `cancel-verdict.spec.ts`.
   */
  futures_readCancelOutcome(cancelStatus?: FuturesCancelOrderStatus): {
    unknown: boolean
    rawStatus: string
    executedQty: number
    origQty: number
    avgPrice?: number
    limitPrice?: number
    symbol?: string
    clientOrderId: string
    side: string
    type: string
  } {
    const unknownOutcome = {
      unknown: true,
      rawStatus: 'cancelled',
      executedQty: 0,
      origQty: 0,
      clientOrderId: '',
      side: 'buy',
      type: 'LIMIT',
    }
    if (!cancelStatus || cancelStatus.status === 'notFound') {
      return unknownOutcome
    }

    const events = cancelStatus.orderEvents ?? []
    // Every event carries a snapshot of the order it happened to, so side,
    // quantity and limit price come from Kraken rather than being assumed.
    const snapshot = events.reduce<FuturesOrderJson | undefined>(
      (acc, e) =>
        acc ??
        ('order' in e
          ? e.order
          : 'orderPriorExecution' in e
            ? e.orderPriorExecution
            : 'old' in e
              ? e.old
              : undefined),
      undefined,
    )
    // EXECUTION events are only the fills the cancel raced; the order may have
    // filled before this batch too. Each execution's `orderPriorExecution`
    // states the order before it executed, so the earliest one's `filled` is
    // what had filled before the batch, and adding the batch's amounts gives
    // the total. A snapshot taken after the executions (a CANCEL's `order`)
    // may already include them, so take the largest of these lower bounds
    // instead of adding them up.
    const { executedQty: executedFromEvents, avgPrice: batchAvgPrice } =
      this.futures_readExecutionPrice(events)
    const priorFills = events.flatMap((e) =>
      e.type === 'EXECUTION' && 'orderPriorExecution' in e
        ? [e.orderPriorExecution?.filled || 0]
        : [],
    )
    const filledBeforeBatch = priorFills.length ? Math.min(...priorFills) : 0
    const snapshotFilled = events.reduce(
      (acc, e) =>
        Math.max(
          acc,
          ('order' in e ? e.order?.filled : undefined) || 0,
          ('old' in e ? e.old?.filled : undefined) || 0,
        ),
      0,
    )
    const executedQty = Math.max(
      filledBeforeBatch + executedFromEvents,
      snapshotFilled,
    )
    // The batch's price only describes the whole fill when the batch is the
    // whole fill. Otherwise leave it unset so the caller reads the order's
    // fills rather than pricing earlier fills at this batch's average.
    const avgPrice =
      executedFromEvents > 0 && executedFromEvents >= executedQty
        ? batchAvgPrice
        : undefined

    if (cancelStatus.status === 'filled' && executedQty <= 0) {
      return unknownOutcome
    }

    return {
      unknown: false,
      // `filled` is Kraken's own word for "already fully executed". For
      // `cancelled`, `futures_deriveOrderStatus` keeps CANCELED while the
      // executed quantity above still carries any partial fill.
      rawStatus: cancelStatus.status === 'filled' ? 'filled' : 'cancelled',
      executedQty,
      origQty: snapshot?.quantity || 0,
      avgPrice,
      limitPrice: snapshot?.limitPrice,
      symbol: snapshot?.symbol,
      clientOrderId: cancelStatus.cliOrdId ?? snapshot?.cliOrdId ?? '',
      side: snapshot?.side || 'buy',
      type: snapshot?.type || 'LIMIT',
    }
  }

  /**
   * Map Kraken order type to common format
   */
  private mapOrderType(type: string): OrderTypeT {
    return type.toLowerCase() === 'market' ? 'MARKET' : 'LIMIT'
  }

  /**
   * Normalize Kraken symbol format to our format (XXBTZUSD -> BTC-USD)
   * Uses symbol mapper with fallback to basic conversion
   */
  private async normalizeSymbol(krakenSymbol: string): Promise<string> {
    return this.symbolMapper.toOurSymbol(krakenSymbol)
  }

  /**
   * Convert our symbol format to Kraken format (BTC-USD -> XXBTZUSD)
   * Uses symbol mapper with fallback to basic conversion
   */
  private async toKrakenSymbol(symbol: string): Promise<string> {
    return this.symbolMapper.toKrakenSymbol(symbol)
  }

  /**
   * Our name for a futures row. A contract Kraken no longer lists is not in the
   * map, so the one the caller asked for keeps the name it was asked by.
   */
  private async futuresRowSymbol(
    krakenSymbol: string,
    asked?: string,
  ): Promise<string> {
    return asked && krakenSymbol === (await this.toKrakenSymbol(asked))
      ? asked
      : this.normalizeSymbol(krakenSymbol)
  }

  /**
   * Convert Kraken spot order to common format
   */
  private convertOrder(order: {
    orderId: string
    symbol: string
    clientOrderId?: string
    price: string
    origQty: string
    executedQty: string
    status: string
    type: string
    side: string
    updateTime?: number
    transactTime?: number
    /** Raw `fee` from Kraken's order payload — the fee it actually charged. */
    fee?: string
    /** Raw `oflags`, which names the currency the fee came out of. */
    oflags?: string
  }): CommonOrder {
    const fee = krakenOrderFee(order.fee, order.oflags, order.side)
    return {
      ...fee,
      symbol: order.symbol,
      orderId: order.orderId,
      clientOrderId: order.clientOrderId || '',
      transactTime: order.transactTime || Date.now(),
      updateTime: order.updateTime || Date.now(),
      price: order.price,
      origQty: order.origQty,
      executedQty: order.executedQty,
      status: this.mapOrderStatus(order.status),
      type: this.mapOrderType(order.type),
      side: order.side as OrderSideType,
    }
  }

  /**
   * Convert Kraken futures order to common format
   */
  private futures_convertOrder(order: {
    orderId: string
    symbol: string
    clientOrderId?: string
    price?: number
    avgPrice?: number
    origQty?: number
    executedQty?: number
    status: string
    type: string
    side: string
    updateTime?: number
    transactTime?: number
  }): CommonOrder {
    // Kraken Futures order objects only expose the LIMIT price, so callers pass the
    // real (size-weighted) average fill price as `avgPrice` for filled orders. Mirror
    // the Binance-futures contract: `price` carries the fill price when known so
    // downstream (deal entry/avg) records the actual execution, not the limit.
    const avgPrice =
      order.avgPrice && isFinite(order.avgPrice) ? order.avgPrice : undefined
    // Give main-app the fill notional so its order-fill logic resolves the true
    // average (quote/base) instead of the limit price on both the placement and
    // poll/reconcile paths.
    const cummulativeQuoteQty =
      avgPrice && order.executedQty
        ? (avgPrice * order.executedQty).toString()
        : undefined
    const order2: CommonOrder = {
      symbol: order.symbol,
      orderId: order.orderId,
      clientOrderId: order.clientOrderId || '',
      transactTime: order.transactTime || Date.now(),
      updateTime: order.updateTime || Date.now(),
      price: (avgPrice ?? order.price)?.toString() || '0',
      avgPrice: avgPrice?.toString() || '',
      cummulativeQuoteQty,
      origQty: order.origQty?.toString() || '0',
      executedQty: order.executedQty?.toString() || '0',
      status: this.mapOrderStatus(order.status),
      type: this.mapOrderType(order.type),
      side: order.side.toUpperCase() as OrderSideType,
    }
    return order2
  }

  /**
   * Kraken Futures `getOrderStatus` / `getOrderEvents` responses only carry the
   * order's LIMIT price, never its execution price — so a limit order that fills
   * better than its limit would be recorded at the (worse) limit price, understating
   * deal P/L. This fetches the account fills and returns the size-weighted average
   * execution price for the given order. Returns null when no matching fills are
   * found or on any error, so callers fall back to the limit price. Only call when
   * the order has a non-zero filled quantity to avoid needless rate-limit spend.
   */
  private async futures_getAvgFillPrice(
    orderId?: string,
    clientOrderId?: string,
  ): Promise<number | null> {
    return (
      (await this.futures_getFillTotals(orderId, clientOrderId))?.avgPrice ??
      null
    )
  }

  /**
   * Executed size and size-weighted price of one order, summed from the
   * account fills Kraken reports against it. Same source and same failure
   * handling as the average-price lookup it backs; `null` when the fills page
   * holds nothing for this order or the call fails.
   */
  private async futures_getFillTotals(
    orderId?: string,
    clientOrderId?: string,
  ): Promise<{
    executedQty: number
    avgPrice: number
    /** From the fills themselves, for a caller that has nothing else. */
    orderId: string
    side: string
    symbol: string
    lastFillAt: number
  } | null> {
    if (!this.derivativesClient || (!orderId && !clientOrderId)) return null
    try {
      await this.checkLimits('getFills')
      const result = await this.derivativesClient.getFills()
      if (result.result !== 'success') {
        // An application-layer refusal at HTTP 200. This is where a key that
        // lacks the query-trades permission lands, and where the old bare
        // `catch` made a permanent failure indistinguishable from a blip.
        this.logAvgFillPriceFailure(
          `${(result as { error?: string }).error || result.result || 'unknown'}`,
        )
        return null
      }
      if (!result.fills?.length) return null
      const matches = result.fills.filter(
        (f) =>
          (clientOrderId && f.cliOrdId === clientOrderId) ||
          (orderId && f.order_id === orderId),
      )
      // Not an error: `getFills()` returns Kraken's most recent page, so an
      // order that filled outside it simply is not here. Callers fall back to
      // the limit price, which for a resting limit order IS the fill price.
      if (!matches.length) return null
      let notional = 0
      let size = 0
      let lastFillAt = 0
      for (const fill of matches) {
        notional += fill.price * fill.size
        size += fill.size
        lastFillAt = Math.max(lastFillAt, +new Date(fill.fillTime) || 0)
      }
      if (size <= 0) return null
      // Summed floats: 0.0042 + 0.132 must compare equal to 0.1362.
      return {
        executedQty: +size.toFixed(10),
        avgPrice: notional / size,
        orderId: `${matches[0].order_id ?? ''}`,
        side: `${matches[0].side ?? 'buy'}`,
        symbol: `${matches[0].symbol ?? ''}`,
        lastFillAt,
      }
    } catch (e) {
      this.logAvgFillPriceFailure(e instanceof Error ? e.message : `${e}`)
      // Never break order recording over a price refinement — the caller still
      // records the order, at its limit price.
      return null
    }
  }

  /**
   * Surface an avg-fill-price lookup failure without either spamming the log or
   * swallowing it.
   *
   * A permission failure is permanent: it recurs on every filled order for that
   * key, forever, and silently downgrades the recorded price to the order's
   * limit price. That is worth an error line. A 429 or a 5xx fixes itself and is
   * worth at most a warning. Both are logged at most once an hour per key so a
   * busy account cannot drown the signal.
   *
   * The key itself is NEVER logged — only a short non-reversible fingerprint,
   * enough to tell two accounts apart. `reason` goes through `safeStringify`
   * and is truncated because Kraken SDK error objects can carry live
   * credentials, and a log line must never be the thing that leaks one.
   */
  private logAvgFillPriceFailure(reason: string) {
    const permanent = isKrakenPermanentAuthFailure(reason)
    const fingerprint = createHash('sha256')
      .update(this.key ?? '')
      .digest('hex')
      .slice(0, 8)
    const bucket = `${fingerprint}:${permanent ? 'auth' : 'transient'}`
    const now = Date.now()
    const last = krakenAvgPriceFailureLog.get(bucket)
    if (last && now - last < KRAKEN_AVG_PRICE_LOG_TTL) return
    krakenAvgPriceFailureLog.set(bucket, now)

    const detail = safeStringify(reason).slice(0, 300)
    const message =
      `Kraken avg fill price unavailable for key ${fingerprint} ` +
      `(${permanent ? 'PERMANENT — orders for this key are being recorded at their LIMIT price' : 'transient'}): ${detail}`
    if (permanent) {
      Logger.error(message)
    } else {
      Logger.warn(message)
    }
  }

  /**
   * Convert Kraken futures position to common format
   */
  private futures_convertPosition(pos: {
    symbol: string
    side: 'long' | 'short'
    size: number
    price: number
    unrealizedFunding: number | null
    /**
     * The account's leverage preference for this contract: an isolated
     * maxLeverage, `'cross'` when no isolated preference is set, or
     * `undefined` when the preference could not be read.
     */
    leveragePref?: KrakenLeveragePref
  }): PositionInfo {
    // Kraken's position payload carries no leverage — it is a per-contract
    // account preference. This used to be hardcoded `'1'`, and the bot
    // engine's pre-start check compared it with the bot's own leverage, so
    // every Kraken futures bot above 1x refused to start into an existing
    // position ("Leverage in active position is 1, but in settings 2"). Report
    // the real isolated preference; `'0'` means "not an isolated leverage"
    // (cross / dynamic, or unknown), which the consumer must not compare.
    const isolated = typeof pos.leveragePref === 'number'
    return {
      symbol: pos.symbol,
      initialMargin: '0',
      maintMargin: '0',
      unrealizedProfit: pos.unrealizedFunding?.toString() || '0',
      positionInitialMargin: '0',
      openOrderInitialMargin: '0',
      leverage: isolated ? `${pos.leveragePref}` : '0',
      isolated,
      entryPrice: pos.price.toString(),
      maxNotional: '0',
      positionSide: pos.side === 'long' ? 'LONG' : 'SHORT',
      positionAmt: pos.size.toString(),
      notional: '0',
      isolatedWallet: '0',
      updateTime: Date.now(),
      bidNotional: '0',
      askNotional: '0',
    }
  }

  // ===========================
  // Account & Authentication
  // ===========================

  async getUid(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<string | number>> {
    // Kraken doesn't have a direct UID endpoint, return -1
    return this.returnGood<number>(timeProfile)(-1)
  }

  async getAffiliate(
    _uid: string | number,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<boolean>> {
    // Not supported by Kraken API
    return this.returnGood<boolean>(timeProfile)(false)
  }

  async getRebateOverview(
    _timestamp: number,
  ): Promise<BaseReturn<RebateOverview>> {
    return this.returnBad(this.getEmptyTimeProfile())(
      new Error('Method not supported'),
    )
  }

  async getRebateRecords(
    _timestamp: number,
    _startTime?: number,
    _endTime?: number,
  ): Promise<BaseReturn<RebateRecord[]>> {
    return this.returnBad(this.getEmptyTimeProfile())(
      new Error('Method not supported'),
    )
  }

  /**
   * Kraken Futures pools every collateral currency into one flex account, so a
   * wallet holding only EUR can still margin a USD-quoted perpetual. Report the
   * venue's own `availableMargin` (USD) so order sizing stops reading the
   * absent USD *quantity* as "no funds". Spot and the non-flex account types
   * keep the base behaviour (`null` = use the quote-asset balance).
   */
  async getMarginAvailableUsd(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<number | null>> {
    if (!this.usdm || !this.derivativesClient) {
      return this.returnGood<number | null>(timeProfile, [])(null)
    }

    timeProfile =
      (await this.checkLimits('getAccountBalance', undefined, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')

    return this.derivativesClient
      .getAccounts()
      .then((result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (result.result !== 'success' || !result.accounts) {
          throw new Error(
            `Failed to get margin. Result: ${result.result || 'undefined'}`,
          )
        }
        const flex = result.accounts.flex
        // Only the pooled account type has a cross-collateral figure worth
        // reporting; anything else must fall back to the quote balance.
        const available =
          flex && typeof flex.availableMargin === 'number'
            ? flex.availableMargin
            : null
        return this.returnGood<number | null>(
          timeProfile,
          [],
        )(
          available !== null && isFinite(available) && available >= 0
            ? available
            : null,
        )
      })
      .catch(
        this.handleKrakenErrors(
          this.getMarginAvailableUsd,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /**
   * Executions on this account, newest first. Read-only.
   *
   * The point of this endpoint is reconciliation: every fill carries the client
   * order id WE supplied, so a fill reported against one of our ids for an order
   * we recorded as cancelled-and-unfilled is a fill we lost — provable per fill,
   * with no inference about margin or position size. Trades the user placed by
   * hand carry no client order id of ours and drop out on their own.
   *
   * Rate-limited as a history call (`getTradesHistory`), which is the heavy
   * bucket — this walks account history and must not compete with trading calls
   * for the account's budget. Futures only: Kraken's spot fills live behind a
   * different endpoint and are not needed here.
   *
   * ⚠️ This endpoint is refused for SOME accounts, not all — do not read a
   * failure here as "Kraken never lets us read fills".
   *
   * A 2026-08-08 measurement saw `/derivatives/api/v3/fills` answer
   * `{result:'error', error:'authenticationError'}` (HTTP 200) on two unrelated
   * production accounts, and concluded the keys our users grant simply lack the
   * query-trades permission. **That conclusion was too strong and is wrong as a
   * generalisation.** `futures_getAvgFillPrice` calls the same endpoint on the
   * same credentials from inside this connector, and recorded order history from
   * before that measurement carries — on many accounts, over a long window — an
   * average fill price that ONLY that call can produce. So the endpoint does
   * authenticate, routinely, for the large majority of accounts. The two
   * failures were a sample, not the population.
   *
   * What remains unexplained is why those two refused; a granular per-key
   * permission is still the most likely reason, it just is not universal. An
   * executions-history (`api/history/v3/executions`) fallback was written and
   * removed again: it never once executed, so it was unverified code implying a
   * working path nobody had proven. Do not re-add one without first proving that
   * endpoint authenticates.
   */
  async getAccountFills(
    sinceMs?: number,
    symbol?: string,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<AccountFill[]>> {
    if (!this.usdm) {
      return this.returnGood<AccountFill[]>(timeProfile)([])
    }
    if (!this.derivativesClient) {
      return this.errorClient(timeProfile)
    }

    timeProfile =
      (await this.checkLimits(
        sinceMs ? 'getFillsSince' : 'getFills',
        undefined,
        timeProfile,
      )) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')

    return this.derivativesClient
      .getFills(
        sinceMs ? { lastFillTime: new Date(sinceMs).toISOString() } : undefined,
      )
      .then(async (result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (result.result !== 'success' || !result.fills) {
          throw new Error(
            // Kraken's own refusal word (`authenticationError` for a key
            // without the query-trades permission) rides along, so a caller
            // can tell a permanent refusal from a blip.
            `Failed to get fills. Result: ${result.result || 'undefined'}${
              (result as { error?: string }).error
                ? ` (${(result as { error?: string }).error})`
                : ''
            }`,
          )
        }
        const fills: AccountFill[] = []
        for (const f of result.fills) {
          fills.push({
            fillId: `${f.fill_id}`,
            orderId: `${f.order_id}`,
            clientOrderId: f.cliOrdId ?? '',
            symbol: await this.futuresRowSymbol(f.symbol, symbol),
            side: f.side === 'sell' ? 'SELL' : 'BUY',
            price: `${f.price}`,
            quantity: `${f.size}`,
            timestamp: +new Date(f.fillTime),
            fillType: f.fillType,
          })
        }
        return this.returnGood<AccountFill[]>(timeProfile)(fills)
      })
      .catch(
        this.handleKrakenErrors(
          this.getAccountFills,
          sinceMs,
          symbol,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async getBalance(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<FreeAsset>> {
    if (this.usdm) {
      if (!this.derivativesClient) {
        return this.errorClient(timeProfile)
      }

      timeProfile =
        (await this.checkLimits('getAccountBalance', undefined, timeProfile)) ||
        timeProfile
      timeProfile = this.startProfilerTime(timeProfile, 'exchange')

      return this.derivativesClient
        .getAccounts()
        .then((result) => {
          timeProfile = this.endProfilerTime(timeProfile, 'exchange')
          if (result.result !== 'success' || !result.accounts) {
            const errorDetails = {
              result: result.result,
              hasAccounts: !!result.accounts,
              serverTime: result.serverTime,
              fullResponse: result,
            }
            throw new Error(
              `Failed to get balance. Details: ${safeStringify(errorDetails)}`,
            )
          }

          const balances: FreeAsset = []
          const accounts = result.accounts

          // Handle flex account
          if (accounts.flex) {
            for (const [currency, summary] of Object.entries(
              accounts.flex.currencies,
            )) {
              balances.push({
                asset: currency,
                free: summary.quantity || 0,
                locked: 0,
              })
            }
          }

          // Handle margin accounts
          /* for (const [key, account] of Object.entries(accounts)) {
            if (
              key !== 'flex' &&
              key !== 'cash' &&
              account &&
              'type' in account &&
              account.type === 'marginAccount'
            ) {
              const marginAccount = account as any
              balances.push({
                asset: this.symbolMapper.getActualAssetName(
                  marginAccount.currency || 'UNKNOWN',
                ),
                free: parseFloat(marginAccount.auxiliary?.af || '0'),
                locked: parseFloat(marginAccount.marginRequirements?.im || '0'),
              })
            }
          } */

          return this.returnGood<FreeAsset>(timeProfile)(balances)
        })
        .catch(
          this.handleKrakenErrors(
            this.getBalance,
            this.endProfilerTime(timeProfile, 'exchange'),
          ),
        )
    }

    if (!this.spotClient) {
      return this.errorClient(timeProfile)
    }

    timeProfile =
      (await this.checkLimits('getAccountBalance', undefined, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')

    // BalanceEx, not Balance: the basic endpoint reports only the total, so
    // funds held by open orders were returned as `free` with `locked: 0`.
    // Same "Query funds" permission and rate cost as Balance.
    return this.spotClient
      .getExtendedBalance()
      .then(async (result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')

        if (!result.result) {
          throw new Error('Failed to get balance')
        }

        const balances: FreeAsset = []
        for (const [asset, b] of Object.entries(result.result)) {
          balances.push({
            asset: this.symbolMapper.getActualAssetName(asset),
            ...krakenSpotFreeLocked(b),
          })
        }

        return this.returnGood<FreeAsset>(timeProfile)(balances)
      })
      .catch(
        this.handleKrakenErrors(
          this.getBalance,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /**
   * Spot `BalanceEx` rows BEFORE {@link krakenSpotFreeLocked} reduces them —
   * balance / credit / credit_used / hold_trade per asset, read-only. Same
   * endpoint and rate cost as the spot `getBalance`. Futures has no such row
   * and falls to the base class's NOTOK.
   */
  async getRawBalance(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<RawBalanceRow[]>> {
    if (this.usdm) {
      return super.getRawBalance()
    }
    if (!this.spotClient) {
      return this.errorClient(timeProfile)
    }
    timeProfile =
      (await this.checkLimits('getAccountBalance', undefined, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.spotClient
      .getExtendedBalance()
      .then(async (result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (!result.result) {
          throw new Error('Failed to get balance')
        }
        const rows: RawBalanceRow[] = Object.entries(result.result).map(
          ([asset, b]) =>
            krakenSpotRawRow(this.symbolMapper.getActualAssetName(asset), b),
        )
        return this.returnGood<RawBalanceRow[]>(timeProfile)(rows)
      })
      .catch(
        this.handleKrakenErrors(
          this.getRawBalance,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /**
   * Futures account log (`api/history/v3/account-log`), newest first: what the
   * venue booked per fill / liquidation / funding — fee, realised P&L, price,
   * execution id. Read-only. `beforeMs` pages backwards; `count` is clamped by
   * {@link krakenAccountLogCount}. Unlisted in FUTURES_COSTS, so the limiter
   * charges the (higher) unknown-method cost. Spot falls to the base NOTOK.
   */
  async getAccountLog(
    beforeMs?: number,
    count?: number,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<AccountLogEntry[]>> {
    if (!this.usdm) {
      return super.getAccountLog()
    }
    if (!this.derivativesClient) {
      return this.errorClient(timeProfile)
    }
    timeProfile =
      (await this.checkLimits('getAccountLog', undefined, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.derivativesClient
      .getAccountLog({
        sort: 'desc',
        count: krakenAccountLogCount(count),
        ...(Number.isFinite(beforeMs) && (beforeMs as number) > 0
          ? { before: beforeMs }
          : {}),
      })
      .then(async (result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (!result || !Array.isArray(result.logs)) {
          throw new Error('Failed to get account log')
        }
        const rows = (result.logs as KrakenAccountLogRaw[]).map(
          krakenAccountLogRow,
        )
        return this.returnGood<AccountLogEntry[]>(timeProfile)(rows)
      })
      .catch(
        this.handleKrakenErrors(
          this.getAccountLog,
          beforeMs,
          count,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /**
   * Check the key can mint a WS auth token (spot "WebSocket interface"
   * permission). A REST-only key passes every other verify probe but leaves
   * the user-stream connector unable to subscribe (`EGeneral:Permission
   * denied` on `GetWebSocketsToken`), so the user silently loses realtime
   * order updates and falls back to delayed reconcile-sweep fills — surface
   * it at verify time instead. Spot-only: Kraken Futures WS auth signs a
   * challenge with the key itself and has no separate permission. Only a
   * definite permission rejection reports `ok:false`; transient failures
   * (rate limit, 5xx) never block verification.
   */
  async verifyWebsocketPermission(): Promise<{ ok: boolean; reason: string }> {
    if (!this.spotClient) {
      return { ok: true, reason: '' }
    }
    const isPermissionDenied = (s: string) =>
      /EGeneral\s*:?\s*Permission denied/i.test(s)
    try {
      const res = await this.spotClient.getWebSocketsToken()
      const errors: string[] = Array.isArray((res as any)?.error)
        ? (res as any).error
        : []
      if (errors.some(isPermissionDenied)) {
        return { ok: false, reason: errors.join(',') }
      }
      return { ok: true, reason: '' }
    } catch (e: any) {
      const msg = e?.body?.error?.join?.(',') || e?.message || `${e}`
      if (isPermissionDenied(msg)) {
        return { ok: false, reason: msg }
      }
      return { ok: true, reason: '' }
    }
  }

  /**
   * Check the key may READ and CANCEL orders ("Orders and trades - Query open
   * orders & trades" and "- Cancel & close orders" on Kraken). A key that can
   * only place orders passes the Balance and WebSocket probes, and a bot then
   * runs blind: it cannot see its own orders, and when it is closed it cannot
   * cancel them, so they keep resting on the exchange holding the user's funds.
   *
   * Both probes move nothing. Open orders is a read. The cancel addresses a
   * fresh random `cl_ord_id` that no order can carry, so a permitted key gets
   * `EOrder:Unknown order` and only a key without the permission gets
   * `EGeneral:Permission denied`. As with the WebSocket probe, only a definite
   * permission refusal reports `ok:false`; anything else (rate limit, 5xx, an
   * unexpected answer) never blocks verification. Spot-only: Kraken Futures
   * keys carry a different permission model.
   */
  async verifyOrderPermissions(): Promise<{
    ok: boolean
    missing?: 'query' | 'cancel'
    reason: string
  }> {
    if (!this.spotClient) {
      return { ok: true, reason: '' }
    }
    const client = this.spotClient
    const denied = async (call: () => Promise<unknown>) => {
      const isPermissionDenied = (s: string) =>
        /EGeneral\s*:?\s*Permission denied/i.test(s)
      try {
        const res = await call()
        const errors: string[] = Array.isArray((res as any)?.error)
          ? (res as any).error
          : []
        return errors.some(isPermissionDenied) ? errors.join(',') : ''
      } catch (e: any) {
        const msg = e?.body?.error?.join?.(',') || e?.message || `${e}`
        return isPermissionDenied(msg) ? msg : ''
      }
    }
    const query = await denied(() => client.getOpenOrders())
    if (query) {
      return { ok: false, missing: 'query', reason: query }
    }
    const cancel = await denied(() =>
      client.cancelOrder({ cl_ord_id: randomUUID() }),
    )
    if (cancel) {
      return { ok: false, missing: 'cancel', reason: cancel }
    }
    return { ok: true, reason: '' }
  }

  /**
   * Kraken publishes nothing that describes a key's own permissions, so it is
   * the only venue we have to probe. `POST /0/private/WithdrawMethods` requires
   * BOTH "Funds permissions - Query" and "Funds permissions - Withdraw", and
   * only lists methods — it moves no money.
   *
   * Because two permissions gate it, a bare denial is ambiguous: it could mean
   * "no withdrawal" or "no funds-query at all". So we first confirm funds-query
   * works via Balance; only then does a denial prove the key cannot withdraw.
   * Anything else is `unknown`. Kraken exposes no IP-binding field.
   */
  override async getKeyPermissions(): Promise<KeyPermissions> {
    if (!this.spotClient) {
      return unknownPermissions(
        'Kraken Futures keys do not expose withdrawal permission',
      )
    }
    const errorsOf = (res: unknown): string[] =>
      Array.isArray((res as any)?.error) ? (res as any).error : []
    let queryFundsOk = false
    try {
      const balance = await this.spotClient.getAccountBalance()
      queryFundsOk = !errorsOf(balance).length
    } catch {
      queryFundsOk = false
    }
    try {
      const res = await this.spotClient.getWithdrawalMethods()
      const errors = errorsOf(res)
      if (!errors.length) {
        return krakenWithdrawState({ queryFundsOk, withdrawMethodsOk: true })
      }
      return krakenWithdrawState({
        queryFundsOk,
        withdrawMethodsOk: false,
        error: errors.join(','),
      })
    } catch (e: any) {
      return krakenWithdrawState({
        queryFundsOk,
        withdrawMethodsOk: false,
        error: e?.body?.error?.join?.(',') || e?.message || `${e}`,
      })
    }
  }

  // ===========================
  // Orders
  // ===========================

  async openOrder(
    order: {
      symbol: string
      side: OrderTypes
      quantity: number
      price: number
      newClientOrderId?: string
      type?: OrderTypeT
      reduceOnly?: boolean
      positionSide?: PositionSide
      marginType?: MarginType
      leverage?: number
    },
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<CommonOrder>> {
    const {
      symbol,
      side,
      quantity,
      price,
      newClientOrderId,
      type = 'LIMIT',
      reduceOnly,
    } = order

    if (this.usdm) {
      if (!this.derivativesClient) {
        return this.errorClient(timeProfile)
      }

      timeProfile =
        (await this.checkLimits('submitOrder', symbol, timeProfile)) ||
        timeProfile
      timeProfile = this.startProfilerTime(timeProfile, 'exchange')

      // Map order type to Kraken format
      const krakenOrderType =
        type === 'LIMIT'
          ? 'lmt'
          : type === 'MARKET'
            ? 'mkt'
            : (type as string).toLowerCase()

      const krakenSymbol = await this.toKrakenSymbol(symbol)

      const orderParams = {
        orderType: krakenOrderType as 'lmt' | 'mkt',
        symbol: krakenSymbol,
        side: side.toLowerCase() as 'buy' | 'sell',
        size: quantity,
        limitPrice: type === 'LIMIT' ? price : undefined,
        cliOrdId: newClientOrderId,
        reduceOnly,
        ...this.brokerParams(),
      }

      return this.derivativesClient
        .submitOrder(orderParams)
        .then(async (result) => {
          timeProfile = this.endProfilerTime(timeProfile, 'exchange')
          if (result.result !== 'success' || !result.sendStatus) {
            throw new Error(
              `Failed to create order. Result: ${result.result || 'undefined'}, SendStatus: ${!!result.sendStatus}`,
            )
          }
          if (result.sendStatus.orderEvents?.length === 0) {
            throw new Error(
              result.sendStatus.status ||
                'Failed to create order, no order events returned',
            )
          }
          this.logBrokerTagged('futures', krakenSymbol, [
            (result.sendStatus as { order_id?: string }).order_id ||
              newClientOrderId ||
              '',
          ])
          // Kraken states what this order actually executed at, right here, in
          // the submit response — and this used to be thrown away in favour of
          // a re-fetch whose only price source is `getOrderStatus` (limit price
          // only) plus `futures_getAvgFillPrice`. When that lookup came back
          // empty the fill was recorded at the order's LIMIT price, which for a
          // MARKET order means "the price we asked for", erasing all slippage.
          // These events cost nothing, need no extra permission, and are exact.
          const placed = this.futures_readExecutionPrice(
            result.sendStatus.orderEvents,
          )
          await sleep(500)
          const fetched = await this.getOrder(
            { symbol, newClientOrderId: orderParams.cliOrdId || '' },
            timeProfile,
          )
          // Only fill a gap — never overwrite a price the fills endpoint
          // resolved, and never invent a quantity: if the re-fetch says nothing
          // executed, believe it and leave the order alone.
          if (
            placed.avgPrice &&
            fetched.status === StatusEnum.ok &&
            fetched.data &&
            +fetched.data.executedQty > 0 &&
            !+(fetched.data.avgPrice || 0)
          ) {
            const executedQty = +fetched.data.executedQty
            fetched.data.avgPrice = `${placed.avgPrice}`
            fetched.data.price = `${placed.avgPrice}`
            fetched.data.cummulativeQuoteQty = `${placed.avgPrice * executedQty}`
          }
          return fetched
        })
        .catch(
          this.handleKrakenErrors(
            this.openOrder,
            order,
            this.endProfilerTime(timeProfile, 'exchange'),
          ),
        )
    }

    if (!this.spotClient) {
      return this.errorClient(timeProfile)
    }

    timeProfile =
      (await this.checkLimits('submitOrder', symbol, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')

    return this.spotClient
      .submitOrder({
        ordertype: type.toLowerCase() as 'limit' | 'market',
        type: side.toLowerCase() as 'buy' | 'sell',
        pair: await this.toKrakenSymbol(symbol),
        volume: quantity.toString(),
        price: type === 'LIMIT' ? price.toString() : undefined,
        // `cl_ord_id` and `userref` are MUTUALLY EXCLUSIVE on AddOrder — a
        // request carrying both is rejected — so this replaces the userref,
        // it does not accompany it.
        cl_ord_id: newClientOrderId
          ? this.krakenClOrdId(newClientOrderId)
          : undefined,
        ...this.xstockParams(symbol),
        ...this.brokerParams(),
      })
      .then(async (result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')

        if (!result.result || result.error?.length) {
          throw new Error(result.error?.[0] || 'Failed to create order')
        }

        const orderIds = result.result.txid || []
        this.logBrokerTagged('spot', symbol, orderIds)

        await sleep(500)
        // Re-fetch by the Kraken txid via QueryOrders. This stays the primary
        // read even now that the order carries a cl_ord_id: QueryOrders is the
        // one lookup that is authoritative for open AND closed orders in a
        // single call, so it also covers the closed-orders consistency lag for
        // an instantly-filled market order — which the open-orders scan cannot,
        // and which silently lost fills on the deal (community thread 4890).
        const txid = orderIds?.[0]
        if (txid) {
          // QueryOrders can briefly lag right after submit, so a single miss
          // does not mean the order failed — we hold its txid and the submit
          // succeeded. Retry the exact lookup a few times before falling back
          // to a list scan, which would report a just-placed order as "not
          // found" (false negative) if it has not surfaced yet.
          for (let attempt = 0; attempt < 3; attempt++) {
            const fetched = await this.getSpotOrderByTxid(
              txid,
              symbol,
              newClientOrderId || txid,
              timeProfile,
            )
            if (fetched) {
              return fetched
            }
            await sleep(500)
          }
        }
        // Last resort: prefer the Kraken txid so getOrder() re-routes through
        // the exact isKrakenSpotTxid() path; only fall back to the client-order-id
        // lookup when no txid was returned at all. Reading by txid labels the
        // order with the txid, so put back the client id the caller sent: the
        // answer to a placement names the order it was asked to place.
        const lastResort = await this.getOrder(
          { symbol, newClientOrderId: txid || newClientOrderId || '' },
          timeProfile,
        )
        if (txid && newClientOrderId && lastResort.status === StatusEnum.ok) {
          lastResort.data.clientOrderId = newClientOrderId
        }
        return lastResort
      })
      .catch(async (error) => {
        const recovered = await this.recoverAmbiguousSpotSubmit(order, error)
        if (recovered) {
          return recovered
        }
        return this.handleKrakenErrors(
          this.openOrder,
          order,
          this.endProfilerTime(timeProfile, 'exchange'),
        )(error)
      })
  }

  /**
   * Spot AddOrder errors whose outcome is UNKNOWN: Kraken gave up on the
   * request, but the matching engine may still have accepted it. Kraken's own
   * guidance for `EService:Deadline elapsed` is "check OpenOrders before
   * retrying — the order may have been placed". `EGeneral:Expired request` is
   * undocumented and arrives seconds after the request was signed, so it is
   * treated the same way. So is `EService:Timeout`, also undocumented: a
   * timeout says nothing about whether the engine got the order.
   *
   * A blind re-send can place the order twice, so for a spot submit these are
   * never retried by `handleKrakenErrors` (`EService:Timeout` stays on
   * `retryErrors` for every read, where a retry is harmless). Neither is it
   * safe to report the order as failed: main-app retires it as CANCELED and
   * nothing re-places it until the bot worker restarts, so a DCA deal sits
   * without its next DCA order for hours.
   */
  private static readonly AMBIGUOUS_SUBMIT_ERRORS = [
    'EGeneral:Expired request',
    'EService:Deadline elapsed',
    'EService:Timeout',
  ]

  /** Client ids whose one re-send after an ambiguous submit is in flight. */
  private readonly ambiguousResends = new Set<string>()

  /**
   * After an ambiguous spot submit, find out what actually happened before
   * answering. Looks the order up by its `cl_ord_id` (open, then closed):
   * - found → return it; the order exists and main-app tracks it as usual;
   * - definitively absent on every read → re-send it ONCE, same client id;
   * - any read failed → `undefined`, so the caller returns the original error
   *   exactly as before. Never re-send on a lookup we could not trust.
   *
   * Returns `undefined` for every error that is not ambiguous, for orders with
   * no client id (nothing to look up by), and for the re-send itself, so a
   * second ambiguous answer cannot start a loop.
   */
  private async recoverAmbiguousSpotSubmit(
    order: Parameters<KrakenExchange['openOrder']>[0],
    error: any,
  ): Promise<BaseReturn<CommonOrder> | undefined> {
    const bodyError = error?.body?.error
    const text = [
      error?.message ?? '',
      ...(Array.isArray(bodyError) ? bodyError : [bodyError ?? '']),
    ].join(' ')
    const ambiguous = KrakenExchange.AMBIGUOUS_SUBMIT_ERRORS.find((code) =>
      text.includes(code),
    )
    const clientOrderId = order.newClientOrderId
    if (
      !ambiguous ||
      !clientOrderId ||
      this.ambiguousResends.has(clientOrderId)
    ) {
      return undefined
    }

    // Give the engine time to settle: an order it did accept can take a moment
    // to surface in OpenOrders/ClosedOrders.
    for (let attempt = 0; attempt < 3; attempt++) {
      await sleep(1000)
      const lookup = await this.findSpotOrderByClOrdId(
        clientOrderId,
        order.symbol,
      )
      if (lookup.kind === 'failed') {
        Logger.warn(
          `Kraken ${ambiguous} for ${clientOrderId}: lookup failed (${lookup.reason}); reporting the original error, not re-sending`,
        )
        return undefined
      }
      if (lookup.kind === 'found') {
        Logger.warn(
          `Kraken ${ambiguous} for ${clientOrderId}: the order WAS placed (${lookup.order.data.orderId}); returning it`,
        )
        return lookup.order
      }
    }

    Logger.warn(
      `Kraken ${ambiguous} for ${clientOrderId}: not on the exchange after 3 reads; re-sending once`,
    )
    this.ambiguousResends.add(clientOrderId)
    try {
      return await this.openOrder(order)
    } finally {
      this.ambiguousResends.delete(clientOrderId)
    }
  }

  /**
   * Exact spot lookup by `cl_ord_id` that keeps "Kraken has no such order"
   * apart from "the read failed" — unlike `getOrder`, whose not-found answer
   * reads the same either way. Exact `cl_ord_id` match only: no legacy
   * userref fallback, which collides across Gainium ids.
   */
  private async findSpotOrderByClOrdId(
    clientOrderId: string,
    symbol: string,
  ): Promise<
    | { kind: 'found'; order: BaseReturn<CommonOrder> }
    | { kind: 'absent' }
    | { kind: 'failed'; reason: string }
  > {
    const candidates = this.krakenClOrdIdCandidates(clientOrderId)
    let timeProfile = this.getEmptyTimeProfile()
    const toOrder = async (
      orderId: string,
      orderData: any,
      defaultStatus: string,
    ) =>
      this.returnGood<CommonOrder>(timeProfile)(
        this.convertOrder({
          ...krakenSpotOrderTimes(orderData),
          orderId,
          symbol: await this.normalizeSymbol(orderData.descr?.pair || symbol),
          clientOrderId,
          fee: orderData.fee,
          oflags: orderData.oflags,
          price:
            +(orderData.price || 0) > 0
              ? orderData.price
              : orderData.descr?.price || '0',
          origQty: orderData.vol || '0',
          executedQty: orderData.vol_exec || '0',
          status: orderData.status || defaultStatus,
          type: orderData.descr?.ordertype || 'limit',
          side: orderData.descr?.type?.toUpperCase() || 'BUY',
        }),
      )
    try {
      timeProfile =
        (await this.checkLimits('getOrders', symbol, timeProfile)) ||
        timeProfile
      const open = await this.spotClient!.getOpenOrders()
      if (!open.result || open.error?.length) {
        return {
          kind: 'failed',
          reason: open.error?.join(', ') || 'Failed to get open orders',
        }
      }
      const openHit = Object.entries(open.result.open || {}).find(
        ([, o]) => !!o.cl_ord_id && candidates.includes(o.cl_ord_id),
      )
      if (openHit) {
        return { kind: 'found', order: await toOrder(...openHit, 'NEW') }
      }
      for (const candidate of candidates) {
        timeProfile =
          (await this.checkLimits('getClosedOrders', symbol, timeProfile)) ||
          timeProfile
        const closed = await this.spotClient!.getClosedOrders({
          cl_ord_id: candidate,
        })
        if (!closed.result || closed.error?.length) {
          return {
            kind: 'failed',
            reason: closed.error?.join(', ') || 'Failed to get closed orders',
          }
        }
        const closedHit = Object.entries(closed.result.closed || {}).find(
          ([, o]) => o.cl_ord_id === candidate,
        )
        if (closedHit) {
          return { kind: 'found', order: await toOrder(...closedHit, 'FILLED') }
        }
      }
      return { kind: 'absent' }
    } catch (e) {
      return { kind: 'failed', reason: (e as Error)?.message || `${e}` }
    }
  }

  /**
   * A Kraken spot order txid: 'O' + three dash-separated uppercase
   * alphanumeric groups (e.g. OSVJII-BHJHI-XTNXN4). Gainium client order
   * ids never match this (they start with D-/GRID-/GA- and contain
   * lowercase), so this cleanly distinguishes "resolve by txid" from
   * "resolve by userref" when main-app hands us either.
   */
  private isKrakenSpotTxid(id: string): boolean {
    return /^O[A-Z0-9]{5}-[A-Z0-9]{4,6}-[A-Z0-9]{4,6}$/.test(id)
  }

  /**
   * Is this id already legal as Kraken's FREE-TEXT `cl_ord_id`?
   *
   * "Free format ascii text up to 18 characters". main-app now generates Kraken
   * spot client order ids inside that budget
   * (`main-app core/src/bot/main.ts` `getOrderId`, spec 010), e.g.
   * `GRID-STAB-zT5628` — so from those callers the id needs no encoding at all
   * and the id on the Gainium order row IS the id Kraken holds.
   *
   * This is the discriminator between the new form and the ~35-character legacy
   * one, and it is a property of the id itself, so nothing has to be stored and
   * the two populations can coexist indefinitely. Callers check
   * {@link KrakenExchange#isKrakenSpotTxid} first, so a txid never reaches here.
   */
  private isKrakenFreeTextClOrdId(id: string): boolean {
    return (
      id.length > 0 &&
      id.length <= KRAKEN_FREE_TEXT_CL_ORD_ID_MAX &&
      // ASCII printable, which is all "free format ascii text" can be. Gainium
      // ids are `[A-Za-z0-9-]`; the guard is here for anything else a caller
      // hands us, so a byte Kraken would reject is encoded instead of sent.
      /^[\x20-\x7e]+$/.test(id)
    )
  }

  /**
   * A Gainium client order id as Kraken's native `cl_ord_id`.
   *
   * Kraken accepts exactly three forms: a long UUID (8-4-4-4-12 hex), a SHORT
   * UUID (32 hex, no dashes), or free ASCII text of at most 18 characters.
   *
   * - **New ids pass through verbatim.** main-app generates Kraken spot ids
   *   inside the 18-character free-text budget, so the id is sent as-is. That is
   *   the whole point of the pair of changes: the DB id and the venue id are one
   *   string, so an order can be addressed at Kraken — by us, by an operator, by
   *   any future caller — without re-deriving anything.
   * - **Legacy ids are encoded.** A pre-spec-010 id is ~35 mixed-case
   *   alphanumerics (`D-RO-o54rqRLIW9rTGgeSaVaepKlstZBZpY`) and is none of the
   *   three forms, so it becomes sha256 of the WHOLE id, first 32 hex chars —
   *   the short-UUID form. Deterministic, so submitOrder, getOrder and
   *   cancelOrder all recompute the same value with nothing stored; 128 bits, so
   *   two client ids do not collide.
   *
   * Truncating a legacy id to 18 characters instead is deliberately NOT done:
   * `D-RO-` plus 13 characters is not unique across a bot's orders, and a
   * non-injective encoding is the entire defect this replaces
   * (`userref = parseInt(id.substring(0,8), 16)` collapsed every `D-*` id to 13,
   * every `CMB-*` to 12 and every `GRID-*` to NaN). See
   * `specs/003.kraken-spot-native-cl-ord-id.md`.
   */
  private krakenClOrdId(clientOrderId: string): string {
    if (this.isKrakenFreeTextClOrdId(clientOrderId)) {
      return clientOrderId
    }
    return this.krakenShortUuidClOrdId(clientOrderId)
  }

  /** The short-UUID encoding itself, so its one other caller cannot drift. */
  private krakenShortUuidClOrdId(clientOrderId: string): string {
    return createHash('sha256').update(clientOrderId).digest('hex').slice(0, 32)
  }

  /**
   * Every `cl_ord_id` an order placed under THIS client id could be carrying,
   * most likely first.
   *
   * One value for a legacy id (the sha32 encoding). Two for a new free-text id:
   * the id itself, and its sha32 encoding — because main-app and the connector
   * deploy separately, and an order submitted by the new main-app while the old
   * connector was still running was hashed on the way out. Without the second
   * candidate that order becomes unresolvable the moment this code goes live,
   * `getOrder` answers "Order not found in history", and main-app reads that as
   * a venue denial and retires a live order as a phantom. One extra ClosedOrders
   * call on a miss is the price; the open-orders scan is unfiltered, so there it
   * costs nothing.
   */
  private krakenClOrdIdCandidates(clientOrderId: string): string[] {
    if (!clientOrderId) {
      return []
    }
    if (!this.isKrakenFreeTextClOrdId(clientOrderId)) {
      return [this.krakenClOrdId(clientOrderId)]
    }
    return [clientOrderId, this.krakenShortUuidClOrdId(clientOrderId)]
  }

  /**
   * The answer when the LEGACY userref lookup matched more than one Kraken spot
   * order. Orders placed since `krakenClOrdId` carry a native `cl_ord_id` and
   * are resolved exactly; these are the ones placed before it, which carry only
   * `userref = parseInt(id.substring(0,8), 16)` and nothing to disambiguate
   * with. For them the only honest answers remain "exactly one match, here it
   * is" and this. Reachable until those orders drain off live accounts.
   *
   * `returnBad`, not `throw`, on purpose. A throw in the open-orders scan is
   * caught below and re-asked as a closed-orders lookup, which collides in
   * exactly the same way, and `handleKrakenErrors` would then spend its retry
   * ladder re-deriving a verdict that is deterministic.
   *
   * The wording is load-bearing and is asserted by
   * `ambiguous-userref.spec.ts`: it must match none of main-app's
   * `unknownOrderMessages` (`core/src/bot/main.ts:200`) and must not satisfy
   * `isDefinitiveOrderNotFound` (`:403`) — say "not found" here and
   * `cancelOrderOnExchange` routes the refusal to `_handleUnknownOrder`, which
   * retires a live order as a phantom. An ambiguity is "the call did not
   * succeed", never "the venue says this order does not exist".
   */
  private ambiguousUserrefMatch(
    clientOrderId: string,
    userref: number | undefined,
    count: number,
    list: 'open' | 'closed',
    timeProfile: TimeProfile,
  ): BaseReturn<CommonOrder> {
    return this.returnBad(timeProfile)(
      new Error(
        `Ambiguous order lookup: client order id ${clientOrderId} maps to ` +
          `Kraken userref ${userref}, which matches ${count} ${list} orders. ` +
          `Kraken spot cannot resolve a client order id; refusing to guess. ` +
          `Address this order by its txid.`,
      ),
    )
  }

  /**
   * One QueryOrders row -> `CommonOrder`. Shared by the single-txid lookup and
   * the batch below so the two can never drift: they read the same endpoint and
   * must produce the same order.
   */
  private async convertSpotQueryOrder(
    txid: string,
    orderData: {
      descr?: {
        pair?: string
        price?: string
        ordertype?: string
        type?: string
      }
      fee?: string
      oflags?: string
      price?: string
      vol?: string
      vol_exec?: string
      status?: string
      opentm?: number
      closetm?: number
    },
    symbol: string,
    clientOrderId: string,
  ): Promise<CommonOrder> {
    return this.convertOrder({
      ...krakenSpotOrderTimes(orderData),
      orderId: txid,
      symbol: await this.normalizeSymbol(orderData.descr?.pair || symbol),
      clientOrderId,
      fee: orderData.fee,
      oflags: orderData.oflags,
      // `price` is the average executed price — the real fill price for
      // market orders, whose descr.price is '0'. Fall back to the limit
      // price for unfilled orders.
      price:
        +(orderData.price || 0) > 0
          ? orderData.price
          : orderData.descr?.price || '0',
      origQty: orderData.vol || '0',
      executedQty: orderData.vol_exec || '0',
      status: orderData.status || 'NEW',
      type: orderData.descr?.ordertype || 'limit',
      side: orderData.descr?.type?.toUpperCase() || 'BUY',
    })
  }

  /**
   * Resolve up to 50 spot orders per venue call via QueryOrders, which is
   * authoritative for open AND closed orders and costs the same one REST token
   * whether it carries one txid or fifty.
   *
   * This exists because the reconcile pass is a strictly serial
   * `for (…) await getOrder(o)` and Kraken's private REST budget is tiny — 20
   * tokens decaying at 0.5/s per account. Average Kraken load measured over 6h
   * on 2026-08-31 was 2.5 calls/min, ~8% of that budget, but the sweep arrives
   * in bursts: 11 bursts carried 735 of 913 calls, the largest 119 calls in
   * 51s. Each burst drains the bucket in seconds, after which every further
   * call — including the user's `openOrder` — is parked for the ~2.1s the
   * refusal formula returns. 50.5% of ALL Kraken order placements were queued,
   * 72% of `openOrder` specifically, while Kraken itself never once rate-limited
   * us (zero `EAPI:Rate limit exceeded` fleet-wide over two days). The burst is
   * the whole problem, and one call per 50 orders removes it.
   *
   * Only txids are batched. QueryOrders resolves by txid; the userref path is
   * the ambiguous one (`parseInt(id.slice(0,8),16)`, on which every Gainium id
   * collides — see `getOrder`), and batching an ambiguous lookup would multiply
   * that ambiguity rather than resolve it. Anything not batched here is simply
   * absent from the result and the caller falls back to its per-order path,
   * which is what resolves it today.
   */
  override async getOrdersBatch({
    symbol,
    newClientOrderIds,
  }: {
    symbol: string
    newClientOrderIds: string[]
  }): Promise<BaseReturn<CommonOrder[]>> {
    let timeProfile = this.getEmptyTimeProfile()
    // Kraken Futures has its own multi-id lookup (`getOrderStatus` already
    // takes `cliOrdIds: string[]`), but its not-found path falls through to
    // `getOrderEvents` per order, which is a different shape. Left on the
    // per-order path deliberately rather than half-batched.
    if (this.usdm || !this.spotClient) {
      return super.getOrdersBatch({ symbol, newClientOrderIds })
    }
    const txids = [...new Set(newClientOrderIds)].filter((id) =>
      this.isKrakenSpotTxid(id),
    )
    if (!txids.length) {
      return super.getOrdersBatch({ symbol, newClientOrderIds })
    }

    const orders: CommonOrder[] = []
    let failure = ''
    for (let i = 0; i < txids.length; i += KRAKEN_QUERY_ORDERS_MAX) {
      const chunk = txids.slice(i, i + KRAKEN_QUERY_ORDERS_MAX)
      timeProfile =
        (await this.checkLimits('getOrders', symbol, timeProfile)) ||
        timeProfile
      timeProfile = this.startProfilerTime(timeProfile, 'exchange')
      let result: Awaited<ReturnType<SpotClient['getOrders']>>
      try {
        result = await this.spotClient.getOrders({ txid: chunk.join(',') })
      } catch (error) {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        // The SDK throws on a venue error array even on HTTP 200 (e.g.
        // `EGeneral:Permission denied` for a key that may not query orders).
        // Uncaught, that became a bare 500. Message only — never the error
        // object, which carries the signed request (see `querySpotOrdersChunk`).
        failure = this.krakenErrorMessage(error)
        Logger.warn(
          `Kraken spot batch order lookup failed for ${chunk.length} orders on ${symbol}: ${failure}`,
        )
        this.noteKrakenRateLimit(error)
        break
      }
      timeProfile = this.endProfilerTime(timeProfile, 'exchange')
      if (!result.result || result.error?.length) {
        // A partial batch is still useful: the caller resolves whatever came
        // back and falls back per-order for the rest. Only a batch that
        // resolved NOTHING is reported as a failure.
        break
      }
      for (const txid of chunk) {
        const orderData = result.result[txid]
        if (!orderData) {
          continue
        }
        orders.push(
          await this.convertSpotQueryOrder(txid, orderData, symbol, txid),
        )
      }
    }

    if (!orders.length) {
      // A thrown lookup answers with the venue's own reason, not the
      // "not supported" decline: main-app latches batching off for the
      // process on that wording, and a permission or transient error is not
      // the venue lacking a batch route.
      if (failure) {
        return this.returnBad(timeProfile)(new Error(failure))
      }
      return super.getOrdersBatch({ symbol, newClientOrderIds })
    }
    return this.returnGood<CommonOrder[]>(timeProfile)(orders)
  }

  /**
   * ONE QueryOrders call for up to {@link KRAKEN_QUERY_ORDERS_MAX} txids, for
   * the bulk paths. Returns the rows Kraken answered with, or `null` when the
   * CALL did not succeed.
   *
   * The `null` is the point: a caller must be able to tell "the venue answered
   * and has no such order" from "we could not ask". Collapsing the two would
   * make a nonce collision or an outage look like a venue denial, which is how
   * a live order gets retired — the same distinction
   * {@link querySpotOrderByTxid} exists to keep for the single-id lookup.
   *
   * Charged through `checkLimits` like every other read (one REST token,
   * whatever the chunk size), and `timeProfile` is the caller's own object,
   * which this mutates in place the way every other call site does.
   */
  private async querySpotOrdersChunk(
    txids: string[],
    symbol: string,
    timeProfile: TimeProfile,
  ): Promise<Record<string, KrakenSpotOrderRow> | null> {
    if (!this.spotClient || !txids.length) {
      return null
    }
    try {
      timeProfile =
        (await this.checkLimits('getOrders', symbol, timeProfile)) ||
        timeProfile
      timeProfile = this.startProfilerTime(timeProfile, 'exchange')
      const result = await this.spotClient.getOrders({ txid: txids.join(',') })
      timeProfile = this.endProfilerTime(timeProfile, 'exchange')
      if (!result.result || result.error?.length) {
        return null
      }
      return result.result as Record<string, KrakenSpotOrderRow>
    } catch (error) {
      this.endProfilerTime(timeProfile, 'exchange')
      // Message only — NEVER the error object. @siebly/kraken-api's
      // `parseException` staples the live API-Key / API-Sign headers onto what
      // it throws (see `querySpotOrderByTxid`), so logging it raw puts
      // credentials in a pm2 line.
      Logger.warn(
        `Kraken spot batch order lookup failed for ${txids.length} orders on ${symbol}: ${this.krakenErrorMessage(error)}`,
      )
      this.noteKrakenRateLimit(error)
      return null
    }
  }

  /**
   * What the venue or the transport actually said, and nothing else.
   *
   * Never returns or logs the thrown object: for a spot HTTP failure that
   * object carries the request's live `API-Key` / `API-Sign` headers (see the
   * note on `querySpotOrderByTxid`). Kraken's own error array is preferred when
   * there is one, because that is the text main-app classifies on — a timeout
   * or a reset is ambiguous (the orders may have been placed), a validation
   * rejection is definitive.
   */
  private krakenErrorMessage(error: unknown): string {
    if (typeof error === 'string') {
      return error
    }
    const e = error as {
      body?: { error?: string[] }
      message?: string
      code?: string | number
    }
    const fromBody = Array.isArray(e?.body?.error)
      ? e.body.error.join(', ')
      : ''
    return (
      fromBody ||
      e?.message ||
      (e?.code ? `Kraken request failed with status ${e.code}` : '') ||
      'Kraken request failed'
    )
  }

  /**
   * Tell the limiter about a real Kraken rate-limit rejection, the way
   * `handleKrakenErrors` does — the bulk paths do not run through it (they must
   * never re-drive a send), so they have to note this themselves or an account
   * whose true budget is tighter than assumed never gets its tier downgrade.
   *
   * Only the per-ACCOUNT spellings. Kraken's public limit is per egress IP and
   * says nothing about any account's private budget.
   */
  private noteKrakenRateLimit(error: unknown) {
    const message = this.krakenErrorMessage(error)
    if (
      message.includes('EAPI:Rate limit exceeded') ||
      message.includes('apiLimitExceeded')
    ) {
      limitHelper.noteRateLimited(hashKrakenKey(this.key))
    }
  }

  /**
   * Cancel up to {@link KRAKEN_CANCEL_BATCH_MAX} spot orders per venue call via
   * `CancelOrderBatch`, and report the ones this call OBSERVED as cancelled.
   *
   * The single-order path costs two private-REST tokens per order (resolve the
   * txid, then cancel) against a per-key bucket of 20 refilling at 0.5/s, so
   * closing a deal with tens of resting orders is paced by the bucket and not
   * by the venue. One read plus one cancel for a whole chunk removes that.
   *
   * What it will NOT do is claim more than it saw. Kraken's bulk cancel answers
   * `{count}` and nothing else, so:
   *
   * - orders the pre-read shows as already terminal are left out entirely —
   *   they are not even sent, and the fill/cancel race they represent stays
   *   with the per-order path that owns it (unknown-order ladder included);
   * - when `count` matches what was sent, every id sent is reported cancelled,
   *   described by the row read moments earlier — the same "report the real
   *   order, never synthesised zeros" rule as `spotCancelByTxid` (spec 013);
   * - when it does not match, or the call's outcome is unknown, the chunk is
   *   re-read and ONLY rows the venue now calls `canceled` are reported, from
   *   that fresh read, so a partial fill carries its real executed quantity.
   *
   * Anything absent from the answer means "I did not cancel this / cannot vouch
   * for it", and the caller cancels it one by one exactly as it does today.
   */
  override async cancelOrdersBatch({
    symbol,
    newClientOrderIds,
  }: {
    symbol: string
    newClientOrderIds: string[]
  }): Promise<BaseReturn<CommonOrder[]>> {
    const timeProfile = this.getEmptyTimeProfile()
    // Kraken FUTURES has `batchOrder`, but it is a different contract (send +
    // cancel + edit in one envelope, with its own per-element status shape) and
    // the futures cancel path already reports a real outcome. Left on the
    // per-order path deliberately rather than half-batched.
    if (this.usdm || !this.spotClient) {
      return super.cancelOrdersBatch({ symbol, newClientOrderIds })
    }
    // Only txids. Kraken's bulk cancel also accepts `cl_ord_ids`, but a
    // Gainium client order id resolves ambiguously on this venue (see
    // `getOrder`), and a bulk call is the worst place to resolve an ambiguity —
    // it would cancel somebody else's order with no way to notice. Anything not
    // a txid is simply absent from the answer and the caller resolves it the
    // way it does today.
    const txids = [...new Set(newClientOrderIds)].filter((id) =>
      this.isKrakenSpotTxid(id),
    )
    // One order is not a batch: it costs the same two REST calls as the
    // per-order path and skips its unknown-order handling.
    if (txids.length < 2) {
      return this.nothingCancelledInBatch(timeProfile)
    }

    const cancelled: CommonOrder[] = []
    for (let i = 0; i < txids.length; i += KRAKEN_CANCEL_BATCH_MAX) {
      const chunk = txids.slice(i, i + KRAKEN_CANCEL_BATCH_MAX)

      // (a) One read for the chunk. This is both the `lastSeen` each reported
      // order is described by and the filter for what is worth sending.
      const rows = await this.querySpotOrdersChunk(chunk, symbol, timeProfile)
      if (!rows) {
        continue
      }
      const live = chunk.filter((txid) =>
        KRAKEN_CANCELLABLE_STATUSES.has(rows[txid]?.status ?? ''),
      )
      // (b) Same rule as above, now that we know what is actually open.
      if (live.length < 2) {
        continue
      }

      // (c) What Kraken's matching engine will charge for these exact cancels:
      // its penalty is scaled by how long each order has rested, and the read
      // above carries `opentm` for every one of them. A missing `opentm` is
      // charged the worst case rather than assumed cheap.
      const now = Date.now()
      const engineCost = live.reduce((sum, txid) => {
        const opentm = rows[txid]?.opentm
        const ageSeconds =
          opentm === undefined ? NaN : (now - opentm * 1000) / 1000
        return sum + krakenCancelCostForAge(ageSeconds)
      }, 0)

      const outcome = await this.cancelSpotBatchChunk(
        live,
        symbol,
        engineCost,
        timeProfile,
      )

      // (e) The venue cancelled exactly what it was handed. Report each one as
      // the order we read, with the one thing actually observed — CANCELED.
      // Never promoted to FILLED even when the row carries fills: that is the
      // engine's decision (spec 013 §3).
      if (outcome === live.length) {
        for (const txid of live) {
          cancelled.push({
            ...(await this.convertSpotQueryOrder(
              txid,
              rows[txid],
              symbol,
              // The txid as the client order id, exactly like `getOrdersBatch`:
              // the caller keys on `orderId`, and inventing a client id here
              // would be asserting something we did not read.
              txid,
            )),
            orderId: txid,
            status: 'CANCELED',
          })
        }
        continue
      }

      // (f) Anything else — a count that disagrees, or a call whose outcome we
      // do not know — is decided by the venue, not by us. Re-read the chunk and
      // report only what it now calls `canceled`, converted from that FRESH row
      // so a fill that landed in the race carries its real executed quantity.
      // If the re-read cannot answer either, this chunk contributes nothing and
      // the caller cancels it per order. One bad chunk never throws: the chunks
      // already resolved are still an answer.
      const after = await this.querySpotOrdersChunk(live, symbol, timeProfile)
      if (!after) {
        continue
      }
      for (const txid of live) {
        const row = after[txid]
        if (row?.status !== 'canceled') {
          continue
        }
        cancelled.push({
          ...(await this.convertSpotQueryOrder(txid, row, symbol, txid)),
          orderId: txid,
          status: 'CANCELED',
        })
      }
    }

    // Nothing observed is not an answer, and the caller loops as it does
    // today.
    if (!cancelled.length) {
      return this.nothingCancelledInBatch(timeProfile)
    }
    return this.returnGood<CommonOrder[]>(timeProfile)(cancelled)
  }

  /**
   * "This venue batches, and this batch cancelled nothing" — deliberately NOT
   * worded as the base class's "not supported".
   *
   * The two mean different things to a caller that remembers the answer. "Not
   * supported" is a fact about the venue, true for the life of the process, and
   * a caller is right to stop asking. "Nothing cancelled" is a fact about THESE
   * orders — they had all filled already, or only one was still resting — and
   * happens routinely. Saying the first when the second is meant would switch
   * bulk cancel off for the venue the first time a batch arrived too late.
   */
  private nothingCancelledInBatch(
    timeProfile: TimeProfile,
  ): BaseReturn<CommonOrder[]> {
    return {
      status: StatusEnum.notok as StatusEnum.notok,
      data: null,
      reason: 'Batch cancel confirmed no orders',
      usage: limitHelper.getUsage(),
      timeProfile,
    }
  }

  /**
   * Send ONE `CancelOrderBatch` and report how many the venue says it
   * cancelled, or `undefined` when the outcome is unknown (the call errored or
   * threw). Never throws, and deliberately does NOT go through
   * `handleKrakenErrors`: that re-invokes the method it wraps, which here is
   * the whole bulk method — a resend, not a retry.
   */
  private async cancelSpotBatchChunk(
    txids: string[],
    symbol: string,
    engineCost: number,
    timeProfile: TimeProfile,
  ): Promise<number | undefined> {
    try {
      timeProfile =
        (await this.checkLimits('cancelOrder', symbol, timeProfile, {
          type: 'cancel',
          engineCost,
        })) || timeProfile
      timeProfile = this.startProfilerTime(timeProfile, 'exchange')
      const result = await this.spotClient!.cancelBatchOrders({ orders: txids })
      timeProfile = this.endProfilerTime(timeProfile, 'exchange')
      if (!result.result || result.error?.length) {
        throw new Error(result.error?.join(', ') || 'Failed to cancel orders')
      }
      return result.result.count
    } catch (error) {
      this.endProfilerTime(timeProfile, 'exchange')
      // Message only — the thrown object carries live credentials.
      Logger.warn(
        `Kraken spot batch cancel of ${txids.length} orders on ${symbol} did not confirm: ${this.krakenErrorMessage(error)}`,
      )
      this.noteKrakenRateLimit(error)
      return undefined
    }
  }

  /**
   * Place 2..{@link KRAKEN_ADD_BATCH_MAX} spot LIMIT orders in ONE
   * `AddOrderBatch` call, all on one pair, and answer every one of them.
   *
   * Same arithmetic as the cancel above, from the other side: the per-order
   * path spends two REST tokens per order (place, then re-read) against a
   * 20-token bucket refilling at 0.5/s, so building a grid is paced by the
   * bucket. One send plus one re-read for the whole batch removes that.
   *
   * Two properties this must never lose:
   *
   * - **The send is never retried.** Kraken validates the whole batch before
   *   submitting any of it, so a validation rejection placed nothing — but a
   *   TIMEOUT may have placed everything, and resending is then a duplicate
   *   batch. A whole-batch failure is returned as `notok` with the venue's own
   *   words, which is what lets the caller classify it.
   * - **A placed order is never reported absent.** If the post-send read lags,
   *   the order is built from what was SENT plus the txid the venue issued —
   *   see the comment at that branch.
   */
  override async openOrdersBatch({
    symbol,
    orders,
  }: {
    symbol: string
    orders: BatchOpenOrder[]
  }): Promise<BaseReturn<BatchOpenResult[]>> {
    let timeProfile = this.getEmptyTimeProfile()
    if (this.usdm || !this.spotClient) {
      return super.openOrdersBatch({ symbol, orders })
    }
    // Kraken's own bounds, checked here so a batch it would reject wholesale is
    // never sent: it takes 2..15 orders on ONE pair, and validates all of them
    // before submitting any.
    if (
      orders.length < KRAKEN_ADD_BATCH_MIN ||
      orders.length > KRAKEN_ADD_BATCH_MAX
    ) {
      return super.openOrdersBatch({ symbol, orders })
    }
    // Everything the answer's shape depends on. A MARKET order has no place in
    // a batch whose per-item reply is `{txid}` and whose re-read may lag — it
    // fills immediately and the caller needs its price — and an order without a
    // client order id cannot be matched back to the request at all. A decline
    // sends nothing, so the caller places these the way it does today.
    const usable = orders.every(
      (order) =>
        (order.type ?? 'LIMIT') === 'LIMIT' &&
        !!order.newClientOrderId &&
        Number.isFinite(order.quantity) &&
        order.quantity > 0 &&
        Number.isFinite(order.price) &&
        order.price > 0,
    )
    if (!usable) {
      return super.openOrdersBatch({ symbol, orders })
    }

    timeProfile =
      (await this.checkLimits('submitOrder', symbol, timeProfile, {
        type: 'add',
        engineCost: orders.length,
      })) || timeProfile

    let replies: { txid?: string; error?: string }[]
    try {
      timeProfile = this.startProfilerTime(timeProfile, 'exchange')
      const result = await this.spotClient.submitBatchOrders({
        pair: await this.toKrakenSymbol(symbol),
        // Field for field what the single spot `openOrder` sends, including
        // `cl_ord_id` (which replaces `userref` — the two are mutually
        // exclusive on AddOrder and on its batch form alike).
        orders: orders.map((order) => ({
          ordertype: 'limit' as const,
          type: order.side.toLowerCase() as 'buy' | 'sell',
          volume: order.quantity.toString(),
          price: order.price.toString(),
          cl_ord_id: this.krakenClOrdId(order.newClientOrderId),
        })),
        ...this.xstockParams(symbol),
        ...this.brokerParams(),
      })
      timeProfile = this.endProfilerTime(timeProfile, 'exchange')
      if (!result.result || result.error?.length) {
        throw new Error(result.error?.join(', ') || 'Failed to create orders')
      }
      replies = result.result.orders ?? []
      this.logBrokerTagged(
        'spotBatch',
        symbol,
        replies.map((r) => r.txid ?? ''),
      )
    } catch (error) {
      timeProfile = this.endProfilerTime(timeProfile, 'exchange')
      this.noteKrakenRateLimit(error)
      // NO retry, and no `handleKrakenErrors`: it re-invokes the method it
      // wraps, which here would re-send the whole batch. Kraken's own text is
      // passed through unchanged — main-app classifies on it, and a timeout it
      // cannot recognise is read as "nothing was placed" about a batch that may
      // be live.
      //
      // The one thing added is for a failure Kraken did NOT word. A refusal
      // arrives as Kraken's error array and is definitive: nothing was placed.
      // Anything else — a dropped socket, a bare `Request failed with status
      // code 502` — is silence about a request that may have landed, and those
      // shapes are worded by the HTTP stack, not by us, so the caller's
      // classifier cannot be relied on to know them all. Up to fifteen live
      // orders ride on that reading, so it is said outright, in words the
      // classifier is known to match.
      const message = this.krakenErrorMessage(error)
      const venueWorded = /\bE[A-Za-z]+:/.test(message)
      const outcomeUnknown =
        !venueWorded || /EGeneral:Internal error/i.test(message)
      return this.returnBad(timeProfile)(
        new KrakenError(
          outcomeUnknown
            ? `Server error, batch outcome unknown: ${message}`
            : message,
          String((error as { code?: string | number })?.code ?? ''),
        ),
      )
    }

    // The venue answers positionally, so the id the CALLER gave us is what each
    // answer is keyed by — alignment alone is never the only thing holding the
    // request and the reply together.
    const placed = orders
      .map((order, index) => ({ order, reply: replies[index] }))
      .filter((entry) => !!entry.reply?.txid)

    // QueryOrders can lag right behind a submit, exactly as it does on the
    // single path, so the read is retried a few times for whatever is still
    // missing. Each read is one REST token for every txid still outstanding.
    const rows: Record<string, KrakenSpotOrderRow> = {}
    let missing = placed.map((p) => p.reply!.txid!)
    if (missing.length) {
      await sleep(500)
      for (let attempt = 0; attempt < 3 && missing.length; attempt++) {
        if (attempt > 0) {
          await sleep(500)
        }
        const answered = await this.querySpotOrdersChunk(
          missing,
          symbol,
          timeProfile,
        )
        if (answered) {
          for (const txid of missing) {
            if (answered[txid]) {
              rows[txid] = answered[txid]
            }
          }
        }
        missing = missing.filter((txid) => !rows[txid])
      }
    }

    const results: BatchOpenResult[] = []
    for (let index = 0; index < orders.length; index++) {
      const order = orders[index]
      const reply = replies[index]
      const txid = reply?.txid

      if (!txid) {
        results.push({
          newClientOrderId: order.newClientOrderId,
          // Kraken's per-item `error` is this order's own definitive refusal,
          // passed through in its own words. An item carrying neither a txid
          // nor an error describes nothing at all, and saying so is the only
          // honest answer — the caller must not read silence as "placed".
          reason: reply?.error || 'No result for this order in the batch reply',
        })
        continue
      }

      const row = rows[txid]
      results.push({
        newClientOrderId: order.newClientOrderId,
        order: row
          ? await this.convertSpotQueryOrder(
              txid,
              row,
              symbol,
              order.newClientOrderId,
            )
          : // The re-read still has not caught up. This is NOT an invented
            // order: Kraken issued this txid for this request, so the order is
            // live, and what it was placed as is what we sent. Reporting it
            // absent would make the caller place it again — a duplicate live
            // order, the one outcome worth more than a stale field. Built the
            // way `getOrder`'s open-orders scan builds one, with nothing
            // executed asserted and the reconcile pass to correct it.
            this.convertOrder({
              orderId: txid,
              // Our symbol, not `normalizeSymbol(symbol)`: this order was not
              // read back from Kraken, so there is no Kraken pair name to map.
              symbol,
              clientOrderId: order.newClientOrderId,
              price: order.price.toString(),
              origQty: order.quantity.toString(),
              executedQty: '0',
              status: 'NEW',
              type: 'limit',
              side: order.side,
            }),
      })
    }

    return this.returnGood<BatchOpenResult[]>(timeProfile)(results)
  }

  /**
   * Kraken requires `asset_class: 'tokenized_asset'` on every public/private
   * per-pair call for tokenized-equity ("xStocks") pairs — without it Kraken
   * replies "Unknown asset pair". Returns the param object to spread into the
   * Kraken call for a tokenized pair, or `{}` for ordinary crypto spot pairs
   * (which must NOT carry the param). Spot-only; the futures path never sets
   * tokenized symbols. NOTE: AssetPairs uses `aclass`, everything else uses
   * `asset_class` — this helper is for the `asset_class` callers.
   */
  private xstockParams(ourSymbol: string): {
    asset_class?: 'tokenized_asset'
  } {
    return this.symbolMapper.isTokenized(ourSymbol)
      ? { asset_class: 'tokenized_asset' }
      : {}
  }

  /**
   * API Partner tag for order placement (spot `AddOrder` / `AddOrderBatch`,
   * futures `sendorder`). Omitted when the caller sent no valid code, so an
   * order is never refused over attribution.
   */
  private brokerParams(): { broker?: string } {
    return this.broker ? { broker: this.broker } : {}
  }

  /**
   * One line per order Kraken accepted with `broker` set — the evidence that
   * a given txid / order_id was submitted under the API Partner ID.
   */
  private logBrokerTagged(
    path: 'spot' | 'spotBatch' | 'futures',
    symbol: string,
    orderIds: string[],
  ) {
    if (!this.broker) {
      return
    }
    Logger.log(
      `Kraken broker | ${path} | ${symbol} | ${orderIds.filter(Boolean).join(',')} | ${this.broker}`,
    )
  }

  /**
   * What an exact QueryOrders lookup said about a txid. Three answers, kept
   * apart because a caller must act differently on each:
   *
   *   - `found`   — the venue has the order, open or closed.
   *   - `unknown` — the venue ANSWERED and does not know the txid. The only
   *                 answer an order may ever be retired on.
   *   - `failed`  — the call did not succeed (nonce, rate limit, outage,
   *                 transport). Says nothing about the order. `thrown` tells
   *                 a rejected request (whose error object comes from the SDK
   *                 and carries live credentials — never log it raw) from an
   *                 error array delivered in a 200 body.
   *
   * The distinction is the whole point. Collapsing `unknown` and `failed`
   * into one "could not resolve" is how a transient miss on a FILLED order
   * gets reported to the caller as the venue denying it.
   */
  private async querySpotOrderByTxid(
    txid: string,
    symbol: string,
    clientOrderId: string,
    timeProfile: TimeProfile,
  ): Promise<
    | { kind: 'found'; order: BaseReturn<CommonOrder> }
    | { kind: 'unknown'; reason: string }
    | { kind: 'failed'; error: Error; thrown: boolean }
  > {
    try {
      timeProfile =
        (await this.checkLimits('getOrders', symbol, timeProfile)) ||
        timeProfile
      timeProfile = this.startProfilerTime(timeProfile, 'exchange')
      const result = await this.spotClient!.getOrders({ txid })
      timeProfile = this.endProfilerTime(timeProfile, 'exchange')
      if (result.error?.length) {
        const reason = result.error.join(', ')
        // Kraken's own spelling of "no such order". Anything else in the
        // error array is about the CALL — a nonce, a rate limit, an outage.
        return /EOrder:(Unknown|Invalid) order/.test(reason)
          ? { kind: 'unknown', reason }
          : { kind: 'failed', error: new Error(reason), thrown: false }
      }
      if (!result.result) {
        return {
          kind: 'failed',
          error: new Error('Failed to get orders'),
          thrown: false,
        }
      }
      const orderData = result.result[txid]
      if (!orderData) {
        return {
          kind: 'unknown',
          reason: `QueryOrders has no record of txid ${txid}`,
        }
      }
      return {
        kind: 'found',
        order: this.returnGood<CommonOrder>(timeProfile)(
          await this.convertSpotQueryOrder(
            txid,
            orderData,
            symbol,
            clientOrderId,
          ),
        ),
      }
    } catch (error) {
      this.endProfilerTime(timeProfile, 'exchange')
      return { kind: 'failed', error: error as Error, thrown: true }
    }
  }

  /**
   * Resolve a spot order by its Kraken txid via QueryOrders. Exact —
   * immune to the shared-userref collision in getOrder() — and works
   * regardless of open/closed state. Returns null when the txid can't be
   * resolved right now, for the ONE caller that may legitimately wait and ask
   * again: `openOrder`, which holds a txid the venue issued seconds ago and
   * knows QueryOrders can lag behind it. `getOrder` must not use this — it
   * has to know WHY, and asks {@link querySpotOrderByTxid} directly.
   */
  private async getSpotOrderByTxid(
    txid: string,
    symbol: string,
    clientOrderId: string,
    timeProfile: TimeProfile,
  ): Promise<BaseReturn<CommonOrder> | null> {
    if (!this.spotClient) {
      return null
    }
    const lookup = await this.querySpotOrderByTxid(
      txid,
      symbol,
      clientOrderId,
      timeProfile,
    )
    if (lookup.kind === 'found') {
      return lookup.order
    }
    if (lookup.kind === 'failed' && lookup.thrown) {
      // A lockout or rate-limit rejection is NOT "this txid is unresolvable".
      // Returning null here sends the caller down the userref path, which
      // issues a SECOND request to the very account Kraken has just told us to
      // stop calling — doubling the load at the only moment it must not, and
      // extending the lockout that caused it (#543). Rethrow so the caller's
      // own error handling backs off instead of retrying through this path.
      const msg = `${lookup.error?.message ?? ''} ${safeStringify(lookup.error)}`
      if (
        msg.includes('EGeneral:Temporary lockout') ||
        msg.includes('EAPI:Rate limit exceeded') ||
        msg.includes('EGeneral:Too many requests')
      ) {
        throw lookup.error
      }
    }
    // Anything else really is non-fatal — caller falls back to getOrder().
    return null
  }

  async getOrder(
    {
      symbol,
      newClientOrderId,
    }: {
      symbol: string
      newClientOrderId: string
    },
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<CommonOrder>> {
    if (this.usdm) {
      if (!this.derivativesClient) {
        return this.errorClient(timeProfile)
      }

      timeProfile =
        (await this.checkLimits('getOrders', symbol, timeProfile)) ||
        timeProfile
      timeProfile = this.startProfilerTime(timeProfile, 'exchange')

      // Did the live open-orders view actually ANSWER about this id, as
      // opposed to the call itself failing? Only the former is evidence the
      // order is absent, and the staleness check in the history fallback below
      // is allowed to act on evidence only — a request that did not come back
      // `success` says nothing about the order and must not be rendered as a
      // definitive negative (the mistake `isDefinitiveOrderNotFound` exists to
      // prevent, with money attached).
      let statusViewAnswered = false

      return this.derivativesClient
        .getOrderStatus({
          cliOrdIds: [newClientOrderId],
        })
        .then(async (result) => {
          timeProfile = this.endProfilerTime(timeProfile, 'exchange')

          if (
            result.result !== 'success' ||
            !result.orders ||
            result.orders.length === 0
          ) {
            statusViewAnswered =
              result.result === 'success' && Array.isArray(result.orders)
            throw new Error('Order not found in active orders')
          }

          statusViewAnswered = true

          const orderInfo = result.orders[0]

          // An element without a status Kraken documents for a real order is
          // "we do not know this id", not "it is resting". Treat it exactly
          // like an empty `orders` array and fall through to the history
          // lookup below. See `futures_isKnownOrderStatus` (bug #366).
          if (
            !orderInfo?.order ||
            !this.futures_isKnownOrderStatus(orderInfo.status)
          ) {
            throw new Error('Order not found in active orders')
          }

          const order = orderInfo.order
          const rawStatus = orderInfo.status || 'NEW'
          const origQty = this.futures_orderStatusSize(
            rawStatus,
            order.quantity || 0,
            order.filled || 0,
          )
          const avgFillPrice =
            (order.filled || 0) > 0
              ? await this.futures_getAvgFillPrice(
                  order.orderId,
                  newClientOrderId,
                )
              : null
          return this.returnGood<CommonOrder>(timeProfile)(
            this.futures_convertOrder({
              orderId: order.orderId || '',
              symbol: await this.normalizeSymbol(order.symbol || symbol),
              clientOrderId: newClientOrderId,
              price: order.limitPrice,
              avgPrice: avgFillPrice ?? undefined,
              origQty,
              executedQty: order.filled,
              status: this.futures_deriveOrderStatus(
                rawStatus,
                order.filled || 0,
                origQty,
              ),
              type: order.type || 'lmt',
              side: order.side || 'buy',
              updateTime: krakenFuturesTimeMs(order.lastUpdateTimestamp),
              transactTime: krakenFuturesTimeMs(order.timestamp),
            }),
          )
        })
        .catch(async (error) => {
          // If order not found in active orders, try order events history
          // getOrderStatus only returns open orders or orders filled/cancelled in last 5 seconds
          if (error.message?.includes('Order not found')) {
            try {
              timeProfile = this.startProfilerTime(timeProfile, 'exchange')
              const eventsResult = await this.derivativesClient!.getOrderEvents(
                {
                  tradeable: await this.toKrakenSymbol(symbol),
                },
              )

              timeProfile = this.endProfilerTime(timeProfile, 'exchange')
              if (!eventsResult.elements) {
                throw new Error('Failed to get order events')
              }

              // The LATEST recorded state of this order, not its placement
              // snapshot — see `krakenLatestHistoryState`.
              const latest = krakenLatestHistoryState(
                eventsResult.elements,
                newClientOrderId,
              )
              if (!latest) {
                // The events page is Kraken's most recent slice of order
                // history, so an order that filled while the user stream was
                // down ages out of it within hours (2026-10-30: combo grid
                // sells that filled during a venue outage were reported "not
                // found" here, and main-app wrote them off as CANCELED with
                // nothing executed). The account fills are a separate record
                // of what actually executed against this client order id.
                //
                // Only when the live status view ANSWERED that it does not
                // hold the id: then the order is not resting, and its fills
                // are its whole execution. Kraken does not say how large the
                // order was, so `origQty` is what executed; main-app keeps its
                // own size and decides whether that was the whole order.
                // No fills (a cancel or reject with nothing executed) stays
                // the not-found it always was.
                const fromFills = statusViewAnswered
                  ? await this.futures_getFillTotals(
                      undefined,
                      newClientOrderId,
                    )
                  : null
                if (!fromFills) {
                  throw new Error('Order not found in history')
                }
                return this.returnGood<CommonOrder>(timeProfile)(
                  this.futures_convertOrder({
                    orderId: fromFills.orderId,
                    symbol: await this.normalizeSymbol(
                      fromFills.symbol || symbol,
                    ),
                    clientOrderId: newClientOrderId,
                    price: fromFills.avgPrice,
                    avgPrice: fromFills.avgPrice,
                    origQty: fromFills.executedQty,
                    executedQty: fromFills.executedQty,
                    status: 'FILLED',
                    type: 'lmt',
                    side: fromFills.side.toLowerCase(),
                    updateTime: fromFills.lastFillAt || undefined,
                    transactTime: fromFills.lastFillAt || undefined,
                  }),
                )
              }
              const order = latest.order
              const quantity = parseFloat(order.quantity || '0')
              let filled = parseFloat(order.filled || '0')
              let avgFillPrice: number | null = null

              // History can still trail the venue, and it is all we have once
              // the user stream is down. The account fills are what actually
              // executed against this client order id; trust them over a
              // snapshot that says less.
              if (latest.kind !== 'rejected' && filled < quantity) {
                const fromFills = await this.futures_getFillTotals(
                  order.uid,
                  newClientOrderId,
                )
                if (fromFills && fromFills.executedQty > filled) {
                  filled = Math.min(fromFills.executedQty, quantity || Infinity)
                  avgFillPrice = fromFills.avgPrice
                }
              }

              // Determine status based on event type and filled amount
              let status = 'NEW'
              if (latest.kind === 'rejected' || latest.kind === 'cancelled') {
                status = 'CANCELED'
              } else if (filled > 0) {
                status = filled >= quantity ? 'FILLED' : 'PARTIALLY_FILLED'
              } else if (
                statusViewAnswered &&
                +new Date() - latest.timestamp >
                  KRAKEN_ORDER_PLACED_PROPAGATION_MS
              ) {
                // Bug #408. `OrderPlaced` records that Kraken once accepted
                // this order — it is not a snapshot of it. We only get here
                // because `getOrderStatus`, the authoritative live view, has
                // already said it does not know the id, so an old placement
                // with nothing filled is the record of how the phantom was
                // born, not evidence it is resting. Reporting NEW is what
                // survived the #375 fix: main-app's `_handleUnknownOrder`
                // treats a successful read as a resolution and clears its
                // `canceledMap` counter, so the 5-attempt force-cancel that
                // exists for exactly this case is never reached and the row
                // sits at NEW forever (7 cancels/18h on `GRID-RO-9BQqa08…`).
                //
                // Surfaced as a definitive not-found so `main-app`'s
                // `isDefinitiveOrderNotFound` matches and the counter can
                // finally saturate. Deliberately narrow: fills above are real
                // evidence at any age, a terminal cancel/reject is handled
                // above, and only a state younger than the propagation floor
                // is still trusted — see that constant.
                throw new Error('Order not found in history')
              }

              if (filled > 0 && avgFillPrice === null) {
                avgFillPrice = await this.futures_getAvgFillPrice(
                  order.uid,
                  newClientOrderId,
                )
              }
              return this.returnGood<CommonOrder>(timeProfile)(
                this.futures_convertOrder({
                  orderId: order.uid || '',
                  symbol: await this.normalizeSymbol(order.tradeable || symbol),
                  clientOrderId: newClientOrderId,
                  price: parseFloat(order.limitPrice || '0'),
                  avgPrice: avgFillPrice ?? undefined,
                  origQty: quantity,
                  executedQty: filled,
                  status: status,
                  type: order.orderType?.toLowerCase() || 'lmt',
                  side: order.direction?.toLowerCase() || 'buy',
                  // When Kraken recorded this state, not when we asked.
                  updateTime: krakenFuturesTimeMs(latest.timestamp),
                  transactTime: krakenFuturesTimeMs(order.timestamp),
                }),
              )
            } catch (historyError) {
              // If both methods fail, return original error
              return this.handleKrakenErrors(
                this.getOrder,
                { symbol, newClientOrderId },
                this.endProfilerTime(timeProfile, 'exchange'),
              )(historyError)
            }
          }

          // For other errors, use standard error handling
          return this.handleKrakenErrors(
            this.getOrder,
            { symbol, newClientOrderId },
            this.endProfilerTime(timeProfile, 'exchange'),
          )(error)
        })
    }

    if (!this.spotClient) {
      return this.errorClient(timeProfile)
    }

    // When main-app resolves a spot order it translates our client id to the
    // stored Kraken txid first (see the kraken branch of bot getOrder), so a
    // txid is what actually arrives here for reconcile / order-status polling.
    // Resolve it exactly via QueryOrders — the userref lookup below can't
    // (parseInt('O…',16)=NaN) and, even for real client ids, collides because
    // every Gainium id shares a prefix. This is what repairs missed-fill
    // reconcile for resting Kraken spot orders (forum #4890).
    if (this.isKrakenSpotTxid(newClientOrderId)) {
      const lookup = await this.querySpotOrderByTxid(
        newClientOrderId,
        symbol,
        newClientOrderId,
        timeProfile,
      )
      if (lookup.kind === 'found') {
        return lookup.order
      }
      // Never fall through to the userref scan for a txid. `parseInt('O…', 16)`
      // is NaN, so that scan cannot find the order and always ends in "Order
      // not found in open orders" — a definitive-looking negative manufactured
      // from a lookup that may merely have failed, about the one list a FILLED
      // order is guaranteed to be absent from. A caller that trusted the
      // wording retired three filled DCA orders as phantoms on a restart,
      // and nothing was logged here because the failure had been swallowed.
      // Report what QueryOrders actually said instead: a venue denial is
      // worded so main-app's `isDefinitiveOrderNotFound` matches it; a failed
      // call keeps its real reason, so it is logged with it, retried here when
      // it is on the retry list (a nonce collision is), and read as ambiguous
      // by the caller when it is not.
      return this.handleKrakenErrors(
        this.getOrder,
        { symbol, newClientOrderId },
        timeProfile,
      )(
        lookup.kind === 'unknown'
          ? new Error(`Order not found: ${lookup.reason}`)
          : lookup.error,
      )
    }

    timeProfile =
      (await this.checkLimits('getOrders', symbol, timeProfile)) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')

    // Asked UNFILTERED on purpose, even though OpenOrders accepts a
    // `cl_ord_id` filter: the legacy userref pass below has to read the same
    // payload, and a filter Kraken did not honour would hand us every open
    // order with nothing to tell them apart — which is the defect this whole
    // path is about. One call, then match locally.
    return this.spotClient
      .getOpenOrders()
      .then(async (result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')

        if (!result.result || result.error?.length) {
          throw new Error(result.error?.[0] || 'Failed to get orders')
        }

        const orders = result.result.open || {}
        const clOrdIds = this.krakenClOrdIdCandidates(newClientOrderId)

        // The exact answer: Kraken carries our own client order id back on
        // every row, so identity is read, not inferred.
        const exact = clOrdIds.length
          ? Object.entries(orders).filter(
              ([, orderData]) =>
                !!orderData.cl_ord_id && clOrdIds.includes(orderData.cl_ord_id),
            )
          : []

        // LEGACY ONLY, and only for a LEGACY-SHAPED id. Orders placed before the
        // cl_ord_id switch carry a `userref = parseInt(id.substring(0,8), 16)`
        // and nothing else, and stay resting on live accounts until they drain —
        // so they must still be findable, or main-app reads "not found" and
        // retires a live order as a phantom. That userref is NOT evidence of
        // identity: parseInt stops at the first non-hex char, so every `D-*` id
        // collapses to 13 and every `CMB-*` to 12. Hence the same rule as before
        // — one candidate is an answer, several are a refusal
        // (`ambiguousUserrefMatch`). A row that carries some OTHER cl_ord_id is
        // definitively not the order asked about and is excluded, so a new order
        // can never be reached this way.
        //
        // A free-text id is never asked this question. It can only exist on an
        // order placed after spec 010, which therefore carries a cl_ord_id and is
        // resolved above or not at all — and its own derived userref collides in
        // exactly the same way (`D-RO-xxxxxx` also reads as 13), so running the
        // scan for it could only ever return somebody else's order.
        const legacyShaped =
          !!newClientOrderId && !this.isKrakenFreeTextClOrdId(newClientOrderId)
        const userref = legacyShaped
          ? parseInt(newClientOrderId.substring(0, 8), 16)
          : undefined
        const matches = exact.length
          ? exact
          : legacyShaped
            ? Object.entries(orders).filter(
                ([, orderData]) =>
                  !orderData.cl_ord_id &&
                  orderData.userref?.toString() === userref?.toString(),
              )
            : []
        if (matches.length > 1) {
          return this.ambiguousUserrefMatch(
            newClientOrderId,
            userref,
            matches.length,
            'open',
            timeProfile,
          )
        }
        const found = matches[0]
        if (found) {
          const [orderId, orderData] = found
          return this.returnGood<CommonOrder>(timeProfile)(
            this.convertOrder({
              ...krakenSpotOrderTimes(orderData),
              orderId,
              symbol: await this.normalizeSymbol(
                orderData.descr?.pair || symbol,
              ),
              clientOrderId: newClientOrderId,
              fee: orderData.fee,
              oflags: orderData.oflags,
              price: orderData.descr?.price || '0',
              origQty: orderData.vol || '0',
              executedQty: orderData.vol_exec || '0',
              status: orderData.status || 'NEW',
              type: orderData.descr?.ordertype || 'limit',
              side: orderData.descr?.type?.toUpperCase() || 'BUY',
            }),
          )
        }

        throw new Error('Order not found in open orders')
      })
      .catch(async (error) => {
        // If order not found in open orders, try closed orders history
        if (error.message?.includes('Order not found')) {
          try {
            // Charged like every other venue call. This was the one Kraken
            // read that skipped the limiter entirely, and it is reached on the
            // hottest path there is — the reconcile fallback for an order that
            // is no longer open, i.e. every fill.
            timeProfile =
              (await this.checkLimits(
                'getClosedOrders',
                symbol,
                timeProfile,
              )) || timeProfile
            timeProfile = this.startProfilerTime(timeProfile, 'exchange')

            const clOrdIds = this.krakenClOrdIdCandidates(newClientOrderId)
            // Legacy-shaped ids only — see the open-orders scan for why a
            // free-text id must never be resolved through a derived userref.
            const legacyShaped =
              !!newClientOrderId &&
              !this.isKrakenFreeTextClOrdId(newClientOrderId)
            const userref = legacyShaped
              ? parseInt(newClientOrderId.substring(0, 8), 16)
              : undefined

            // Filtered server-side, unlike the open-orders scan: ClosedOrders
            // is paginated (50 rows a page), so an unfiltered read would simply
            // miss an order that has since been buried by newer ones.
            const fetchClosed = async (params: {
              cl_ord_id?: string
              userref?: number
            }) => {
              const res = await this.spotClient!.getClosedOrders(params)
              if (!res.result || res.error?.length) {
                throw new Error(res.error?.[0] || 'Failed to get closed orders')
              }
              return Object.entries(res.result.closed || {})
            }

            // The exact answer first. The re-check on the row's own cl_ord_id
            // is not redundant with the filter: a Kraken deployment that
            // ignored an unrecognised parameter would return every closed
            // order, and trusting the filter alone would resolve an arbitrary
            // one — exactly the failure this change removes.
            //
            // A free-text id has a second candidate (its sha32 encoding, for an
            // order submitted while the previous connector was still running —
            // see `krakenClOrdIdCandidates`). ClosedOrders filters server-side
            // and takes one `cl_ord_id`, so the candidates are asked in order and
            // the second is paid for only when the first missed.
            let exactClosed: Awaited<ReturnType<typeof fetchClosed>> = []
            for (const candidate of clOrdIds) {
              exactClosed = (
                await fetchClosed({ cl_ord_id: candidate })
              ).filter(([, orderData]) => orderData.cl_ord_id === candidate)
              if (exactClosed.length) {
                break
              }
            }

            // LEGACY ONLY, and one extra venue call — paid only when the exact
            // lookup found nothing, and only until pre-cl_ord_id orders drain.
            // Same rule as the open-orders scan: one candidate is an answer,
            // several are a refusal, and a row carrying some other cl_ord_id is
            // not a candidate at all. Skipped outright when the derived userref
            // is NaN (every `GRID-*` id — parseInt('GRID-RO-', 16) has no hex
            // digit to read): Kraken was sent `userref: null` for those, so the
            // legacy filter has never matched one and the call is pure cost.
            const closedMatches = exactClosed.length
              ? exactClosed
              : Number.isFinite(userref)
                ? (await fetchClosed({ userref })).filter(
                    ([, orderData]) =>
                      !orderData.cl_ord_id &&
                      orderData.userref?.toString() === userref?.toString(),
                  )
                : []

            timeProfile = this.endProfilerTime(timeProfile, 'exchange')
            if (closedMatches.length > 1) {
              return this.ambiguousUserrefMatch(
                newClientOrderId,
                userref,
                closedMatches.length,
                'closed',
                timeProfile,
              )
            }
            const closedFound = closedMatches[0]
            if (closedFound) {
              const [orderId, orderData] = closedFound
              return this.returnGood<CommonOrder>(timeProfile)(
                this.convertOrder({
                  ...krakenSpotOrderTimes(orderData),
                  orderId,
                  symbol: await this.normalizeSymbol(
                    orderData.descr?.pair || symbol,
                  ),
                  clientOrderId: newClientOrderId,
                  fee: orderData.fee,
                  oflags: orderData.oflags,
                  // avg executed price when filled (descr.price is '0'
                  // for market orders), limit price otherwise
                  price:
                    +(orderData.price || 0) > 0
                      ? orderData.price
                      : orderData.descr?.price || '0',
                  origQty: orderData.vol || '0',
                  executedQty: orderData.vol_exec || '0',
                  status: orderData.status || 'FILLED',
                  type: orderData.descr?.ordertype || 'limit',
                  side: orderData.descr?.type?.toUpperCase() || 'BUY',
                }),
              )
            }

            throw new Error('Order not found in history')
          } catch (historyError) {
            // If both methods fail, return original error
            return this.handleKrakenErrors(
              this.getOrder,
              { symbol, newClientOrderId },
              this.endProfilerTime(timeProfile, 'exchange'),
            )(error)
          }
        }

        // For other errors, use standard error handling
        return this.handleKrakenErrors(
          this.getOrder,
          { symbol, newClientOrderId },
          this.endProfilerTime(timeProfile, 'exchange'),
        )(error)
      })
  }

  async cancelOrder(
    {
      symbol,
      newClientOrderId,
    }: {
      symbol: string
      newClientOrderId?: string
    },
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<CommonOrder>> {
    if (!newClientOrderId) {
      return this.returnBad(timeProfile)(new Error('Client order ID required'))
    }

    // Resolve first, then cancel by the venue txid — deliberately NOT a direct
    // `cancelOrder({ cl_ord_id })`, which would save this round trip. The spot
    // cancel's CommonOrder carries the txid in `orderId`, and main-app's
    // `cancelOrderOnExchange` copies every field of that response onto the
    // order row it holds (`core/src/bot/main.ts`), `orderId` included — that
    // write is the exact mechanism that left 163 Kraken txids each claimed by
    // two order rows. A cl_ord_id cancel returns only `{count}`, so it would
    // have to invent the txid it reports back. `getOrder` is now exact
    // (cl_ord_id, see krakenClOrdId), so the txid this resolves to is the right
    // one; a legacy userref-only order still resolves through the fallback
    // scan and is likewise cancelled by its real txid.
    const orderResult = await this.getOrder(
      { symbol, newClientOrderId },
      timeProfile,
    )

    if (orderResult.status !== StatusEnum.ok) {
      return orderResult as BaseReturn<CommonOrder>
    }

    const orderId = orderResult.data.orderId

    if (!this.usdm) {
      // The order we just read IS the order about to be cancelled, and Kraken
      // spot's cancel reply cannot describe it (see `spotCancelByTxid`). Hand
      // it down so the report is the real order rather than a synthesised one,
      // at no extra cost — the alternative is a second private call on an
      // account whose whole REST budget is 20 tokens at 0.5/s.
      return this.spotCancelByTxid(
        { symbol, orderId: orderId.toString() },
        orderResult.data,
        timeProfile,
      )
    }

    return this.cancelOrderByOrderIdAndSymbol(
      { symbol, orderId: orderId.toString() },
      timeProfile,
    )
  }

  /**
   * Cancel a Kraken SPOT order by txid and report what was cancelled.
   *
   * Kraken spot's REST cancel answers `{count}` and nothing else, so the
   * `CommonOrder` this has to return cannot come from the cancel reply. It used
   * to be invented — `price: '0'`, `origQty: '0'`, `executedQty: '0'`,
   * `type: 'LIMIT'`, `side: 'BUY'` — and main-app's `cancelOrderOnExchange`
   * copies every field of the answer onto the order row it holds
   * (`Object.keys(order)` loop, excluding only `clientOrderId`, `origQty` and
   * `origPrice`). So a SELL limit resting at 565.72 was persisted as a BUY at 0,
   * and a partial fill on a cancelled order as no fill at all — on a large share
   * of Kraken spot cancels, including take profits on long spot deals, which
   * cannot be BUYs at all. Spec `013`.
   *
   * `lastSeen` is the order as the caller read it moments ago. `cancelOrder`
   * always has it (it resolves the txid through `getOrder` first); the
   * by-orderId entry never does, and pays one QueryOrders token to re-read
   * after the cancel.
   *
   * `status` is `CANCELED` regardless: a successful cancel is the only thing
   * actually observed here. Whether a cancelled-with-fills order should be
   * promoted to FILLED is the engine's decision — `setFilledInsteadOfCanceled`
   * and the `promotePartialToFilled` opt-out — and reporting a re-read's
   * `closed` as FILLED would additionally make main-app's terminal cancel fail
   * with "Order was not canceled on exchange".
   */
  private async spotCancelByTxid(
    order: {
      symbol: string
      orderId: string
    },
    lastSeen: CommonOrder | undefined,
    timeProfile: TimeProfile,
  ): Promise<BaseReturn<CommonOrder>> {
    const { symbol, orderId } = order

    if (!this.spotClient) {
      return this.errorClient(timeProfile)
    }

    timeProfile =
      (await this.checkLimits('cancelOrder', symbol, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')

    return this.spotClient
      .cancelOrder({
        txid: orderId,
      })
      .then(async (result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')

        if (!result.result || result.error?.length) {
          throw new Error(result.error?.[0] || 'Failed to cancel order')
        }

        // Only asked when the caller had nothing: QueryOrders is exact and
        // covers a closed order, so it reads the cancelled order back
        // whichever way the cancel went.
        const settled =
          lastSeen ??
          (await this.querySpotOrderByTxid(
            orderId,
            symbol,
            '',
            timeProfile,
          ).then((lookup) =>
            lookup.kind === 'found' ? lookup.order.data : undefined,
          ))

        if (!settled) {
          // Nothing could be established — the venue denied the txid, or the
          // re-read failed. The cancel still succeeded and must still be
          // reported as one (a refusal sends `cancelOrderOnExchange` down its
          // unknown-order ladder and retires a live order), so say what we
          // know and OMIT what we do not: main-app copies a field only when
          // the response HAS it, so an absent `price`/`executedQty`/`type`/
          // `side` leaves the row's own value alone. Asserting `'0'` is what
          // this whole method exists to stop doing. Spec `013` §4.3.
          return this.returnGood<CommonOrder>(timeProfile)({
            symbol,
            orderId,
            clientOrderId: '',
            transactTime: Date.now(),
            updateTime: Date.now(),
            status: 'CANCELED',
          } as unknown as CommonOrder)
        }

        return this.returnGood<CommonOrder>(timeProfile)({
          ...settled,
          orderId,
          status: 'CANCELED',
        })
      })
      .catch(
        this.handleKrakenErrors(
          this.cancelOrderByOrderIdAndSymbol,
          order,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async cancelOrderByOrderIdAndSymbol(
    order: {
      symbol: string
      orderId: string
    },
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<CommonOrder>> {
    const { symbol, orderId } = order

    if (this.usdm) {
      if (!this.derivativesClient) {
        return this.errorClient(timeProfile)
      }

      timeProfile =
        (await this.checkLimits('cancelOrder', symbol, timeProfile)) ||
        timeProfile
      timeProfile = this.startProfilerTime(timeProfile, 'exchange')

      return this.derivativesClient
        .cancelOrder({
          order_id: orderId,
        })
        .then(async (result) => {
          timeProfile = this.endProfilerTime(timeProfile, 'exchange')

          if (result.result !== 'success') {
            throw new Error(
              `Failed to cancel order. Result: ${result.result || 'undefined'}`,
            )
          }

          const outcome = this.futures_readCancelOutcome(result.cancelStatus)

          if (outcome.unknown) {
            // Hand the caller its unknown-order path, which re-fetches and
            // reconciles, rather than asserting a cancel we did not observe.
            throw new Error(`Unknown order ${orderId}`)
          }

          // Only reach for the account fills when the events carried no price.
          const avgPrice =
            outcome.avgPrice ||
            (outcome.executedQty > 0
              ? ((await this.futures_getAvgFillPrice(
                  orderId,
                  outcome.clientOrderId || undefined,
                )) ?? undefined)
              : undefined)

          return this.returnGood<CommonOrder>(timeProfile)(
            this.futures_convertOrder({
              orderId,
              symbol: outcome.symbol
                ? await this.normalizeSymbol(outcome.symbol)
                : symbol,
              clientOrderId: outcome.clientOrderId,
              price: outcome.limitPrice,
              avgPrice,
              origQty: outcome.origQty,
              executedQty: outcome.executedQty,
              status: this.futures_deriveOrderStatus(
                outcome.rawStatus,
                outcome.executedQty,
                outcome.origQty,
              ),
              type: outcome.type,
              side: outcome.side,
            }),
          )
        })
        .catch(
          this.handleKrakenErrors(
            this.cancelOrderByOrderIdAndSymbol,
            order,
            this.endProfilerTime(timeProfile, 'exchange'),
          ),
        )
    }

    // Nothing was read before this cancel — this entry point is addressed by
    // txid alone (main-app's terminal cancel) — so the helper re-reads the
    // order afterwards instead of inventing it.
    return this.spotCancelByTxid({ symbol, orderId }, undefined, timeProfile)
  }

  async getAllOpenOrders(
    symbol?: string,
    returnOrders?: false,
    timeProfile?: TimeProfile,
  ): Promise<BaseReturn<number>>
  async getAllOpenOrders(
    symbol: string | undefined,
    returnOrders: true,
    timeProfile?: TimeProfile,
  ): Promise<BaseReturn<CommonOrder[]>>
  async getAllOpenOrders(
    symbol?: string,
    returnOrders: boolean = false,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<number> | BaseReturn<CommonOrder[]>> {
    if (this.usdm) {
      if (!this.derivativesClient) {
        return this.errorClient(timeProfile)
      }

      timeProfile =
        (await this.checkLimits('getOpenOrders', symbol, timeProfile)) ||
        timeProfile
      timeProfile = this.startProfilerTime(timeProfile, 'exchange')

      return this.derivativesClient
        .getOpenOrders()
        .then(async (result) => {
          timeProfile = this.endProfilerTime(timeProfile, 'exchange')

          if (result.result !== 'success' || !result.openOrders) {
            const errorDetails = {
              result: result.result,
              hasOpenOrders: !!result.openOrders,
              serverTime: result.serverTime,
              fullResponse: result,
            }
            throw new Error(
              `Failed to get open orders. Details: ${safeStringify(errorDetails)}`,
            )
          }

          // No symbol => return ALL open orders (matches the connector-family
          // contract, e.g. Binance). Only map+filter when a symbol is given;
          // calling toKrakenSymbol(undefined) used to crash in the mapper.
          const krakenSymbol = symbol
            ? await this.toKrakenSymbol(symbol)
            : undefined
          const filteredOrders = krakenSymbol
            ? result.openOrders.filter((o) => o.symbol === krakenSymbol)
            : result.openOrders

          if (!returnOrders) {
            return this.returnGood<number>(timeProfile)(filteredOrders.length)
          }

          const commonOrders: CommonOrder[] = []
          for (const order of filteredOrders) {
            const origQty = order.filledSize + (order.unfilledSize || 0)
            commonOrders.push(
              this.futures_convertOrder({
                orderId: order.order_id || '',
                symbol: await this.normalizeSymbol(
                  order.symbol || krakenSymbol || '',
                ),
                clientOrderId: order.cliOrdId || '',
                price: order.limitPrice,
                origQty,
                executedQty: order.filledSize,
                status: this.futures_deriveOrderStatus(
                  order.status || 'NEW',
                  order.filledSize,
                  origQty,
                ),
                type: order.orderType || 'lmt',
                side: order.side || 'buy',
              }),
            )
          }

          return this.returnGood<CommonOrder[]>(timeProfile)(commonOrders)
        })
        .catch(
          this.handleKrakenErrors(
            this.getAllOpenOrders,
            symbol,
            returnOrders,
            this.endProfilerTime(timeProfile, 'exchange'),
          ),
        )
    }

    if (!this.spotClient) {
      return this.errorClient(timeProfile)
    }

    timeProfile =
      (await this.checkLimits('getOpenOrders', symbol, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')

    return this.spotClient
      .getOpenOrders()
      .then(async (result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')

        if (!result.result || result.error?.length) {
          throw new Error(result.error?.[0] || 'Failed to get open orders')
        }

        const orders = result.result.open || {}
        // No symbol => return ALL open orders (connector-family contract).
        // Rows name the pair by its altname (`ZECEUR`), not the AssetPairs
        // key `toKrakenSymbol` returns (`XZECZEUR`), so compare in our format.
        const filteredOrders: Array<[string, (typeof orders)[string]]> = []
        for (const entry of Object.entries(orders)) {
          if (
            !symbol ||
            (await this.normalizeSymbol(entry[1].descr?.pair || '')) === symbol
          ) {
            filteredOrders.push(entry)
          }
        }

        if (!returnOrders) {
          return this.returnGood<number>(timeProfile)(filteredOrders.length)
        }

        const commonOrders: CommonOrder[] = []
        for (const [orderId, order] of filteredOrders) {
          commonOrders.push(
            this.convertOrder({
              ...krakenSpotOrderTimes(order),
              orderId,
              symbol: await this.normalizeSymbol(
                order.descr?.pair || symbol || '',
              ),
              clientOrderId: order.userref?.toString() || '',
              price: order.descr?.price || '0',
              origQty: order.vol || '0',
              executedQty: order.vol_exec || '0',
              status: order.status || 'NEW',
              type: order.descr?.ordertype || 'limit',
              side: order.descr?.type?.toUpperCase() || 'BUY',
            }),
          )
        }

        return this.returnGood<CommonOrder[]>(timeProfile)(commonOrders)
      })
      .catch(
        this.handleKrakenErrors(
          this.getAllOpenOrders,
          symbol,
          returnOrders,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  // ===========================
  // Market Data
  // ===========================

  async latestPrice(
    symbol: string,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<number>> {
    if (this.usdm) {
      if (!this.derivativesClient) {
        return this.errorClient(timeProfile)
      }

      timeProfile =
        (await this.checkLimits('getTicker', symbol, timeProfile)) ||
        timeProfile
      timeProfile = this.startProfilerTime(timeProfile, 'exchange')

      return this.derivativesClient
        .getTicker({ symbol: await this.toKrakenSymbol(symbol) })
        .then((result) => {
          timeProfile = this.endProfilerTime(timeProfile, 'exchange')

          if (result.result !== 'success' || !result.ticker) {
            throw new Error(
              `Failed to get ticker. Result: ${result.result || 'undefined'}, Ticker: ${!!result.ticker}`,
            )
          }

          const price = result.ticker.last || 0
          return this.returnGood<number>(timeProfile)(price)
        })
        .catch(
          this.handleKrakenErrors(
            this.latestPrice,
            symbol,
            this.endProfilerTime(timeProfile, 'exchange'),
          ),
        )
    }

    if (!this.spotClient) {
      return this.errorClient(timeProfile)
    }

    timeProfile =
      (await this.checkLimits('getTicker', symbol, timeProfile)) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')

    return this.spotClient
      .getTicker({
        pair: await this.toKrakenSymbol(symbol),
        ...this.xstockParams(symbol),
      })
      .then((result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')

        if (!result.result || result.error?.length) {
          throw new Error(result.error?.[0] || 'Failed to get ticker')
        }

        const tickers = result.result
        const ticker = Object.values(tickers)[0]
        const price = parseFloat(ticker?.c?.[0] || '0')

        return this.returnGood<number>(timeProfile)(price)
      })
      .catch(
        this.handleKrakenErrors(
          this.latestPrice,
          symbol,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /** Best bid / best ask for a pair from the venue's ticker */
  async bookTicker(
    symbol: string,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<BookTicker>> {
    if (this.usdm) {
      if (!this.derivativesClient) {
        return this.errorClient(timeProfile)
      }

      timeProfile =
        (await this.checkLimits('getTicker', symbol, timeProfile)) ||
        timeProfile
      timeProfile = this.startProfilerTime(timeProfile, 'exchange')

      return this.derivativesClient
        .getTicker({ symbol: await this.toKrakenSymbol(symbol) })
        .then((result) => {
          timeProfile = this.endProfilerTime(timeProfile, 'exchange')

          if (result.result !== 'success' || !result.ticker) {
            throw new Error(
              `Failed to get ticker. Result: ${result.result || 'undefined'}, Ticker: ${!!result.ticker}`,
            )
          }

          const book = toBookTicker(result.ticker.bid, result.ticker.ask)
          if (!book) {
            return this.returnBad(timeProfile)(noBookTicker(symbol))
          }
          return this.returnGood<BookTicker>(timeProfile)(book)
        })
        .catch(
          this.handleKrakenErrors(
            this.bookTicker,
            symbol,
            this.endProfilerTime(timeProfile, 'exchange'),
          ),
        )
    }

    if (!this.spotClient) {
      return this.errorClient(timeProfile)
    }

    timeProfile =
      (await this.checkLimits('getTicker', symbol, timeProfile)) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')

    return this.spotClient
      .getTicker({
        pair: await this.toKrakenSymbol(symbol),
        ...this.xstockParams(symbol),
      })
      .then((result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')

        if (!result.result || result.error?.length) {
          throw new Error(result.error?.[0] || 'Failed to get ticker')
        }

        // b / a are [price, whole lot volume, lot volume].
        const ticker = Object.values(result.result)[0]
        const book = toBookTicker(ticker?.b?.[0], ticker?.a?.[0])
        if (!book) {
          return this.returnBad(timeProfile)(noBookTicker(symbol))
        }
        return this.returnGood<BookTicker>(timeProfile)(book)
      })
      .catch(
        this.handleKrakenErrors(
          this.bookTicker,
          symbol,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async getAllPrices(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<AllPricesResponse[]>> {
    if (this.usdm) {
      if (!this.derivativesClient) {
        return this.errorClient(timeProfile)
      }

      timeProfile =
        (await this.checkLimits('getTickers', undefined, timeProfile)) ||
        timeProfile
      timeProfile = this.startProfilerTime(timeProfile, 'exchange')

      return this.derivativesClient
        .getTickers()
        .then(async (result) => {
          timeProfile = this.endProfilerTime(timeProfile, 'exchange')

          if (result.result !== 'success' || !result.tickers) {
            throw new Error(
              `Failed to get tickers. Result: ${result.result || 'undefined'}, Tickers: ${!!result.tickers}`,
            )
          }
          const prices: AllPricesResponse[] = []
          for (const ticker of result.tickers.filter(
            (t) =>
              t.tag === 'perpetual' &&
              (this.usdm
                ? t.symbol.startsWith('PF')
                : t.symbol.startsWith('PI')),
          )) {
            prices.push({
              pair: await this.normalizeSymbol(ticker.symbol || ''),
              price: ticker.last || 0,
            })
          }

          return this.returnGood<AllPricesResponse[]>(timeProfile)(prices)
        })
        .catch(
          this.handleKrakenErrors(
            this.getAllPrices,
            this.endProfilerTime(timeProfile, 'exchange'),
          ),
        )
    }

    if (!this.spotClient) {
      return this.errorClient(timeProfile)
    }

    timeProfile =
      (await this.checkLimits('getTicker', undefined, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')

    return this.spotClient
      .getTicker()
      .then(async (result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')

        if (!result.result || result.error?.length) {
          throw new Error(result.error?.[0] || 'Failed to get tickers')
        }

        const prices: AllPricesResponse[] = []
        for (const [pair, ticker] of Object.entries(result.result)) {
          prices.push({
            pair: await this.normalizeSymbol(pair),
            price: parseFloat(ticker.c?.[0] || '0'),
          })
        }

        // xStocks aren't in the default Ticker, so deals on Kraken stock
        // pairs had no live/last price → the UI showed "Price unavailable"
        // (and P&L/TP couldn't compute). Fetch the tokenized tickers too
        // (Kraken returns the last price even out of hours). Filter to
        // known tokenized symbols: the `…SPV` twins are not registered as
        // tokenized (collapseKrakenTokenizedPairs), so their prices drop out.
        // Additive + flag-gated; never touches crypto prices.
        if (
          process.env.KRAKEN_XSTOCKS_ENABLED !== 'false' &&
          process.env.KRAKEN_ENV !== 'demo'
        ) {
          try {
            const tok = await this.spotClient!.getTicker({
              asset_class: 'tokenized_asset',
            } as Parameters<typeof this.spotClient.getTicker>[0])
            if (tok.result && !tok.error?.length) {
              for (const [pair, ticker] of Object.entries(tok.result)) {
                const ourSymbol = await this.normalizeSymbol(pair)
                if (this.symbolMapper.isTokenized(ourSymbol)) {
                  prices.push({
                    pair: ourSymbol,
                    price: parseFloat(ticker.c?.[0] || '0'),
                  })
                }
              }
            }
          } catch (error) {
            Logger.warn(
              `Failed to get Kraken tokenized prices: ${error.message}`,
            )
          }
        }

        return this.returnGood<AllPricesResponse[]>(timeProfile)(prices)
      })
      .catch(
        this.handleKrakenErrors(
          this.getAllPrices,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async getExchangeInfo(
    symbol: string,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<ExchangeInfo>> {
    const full = await this.getAllExchangeInfo(timeProfile)

    if (full.status !== StatusEnum.ok) {
      return full
    }

    const info = full.data.find((e) => e.pair === symbol)

    if (!info) {
      return this.returnBad(timeProfile)(new Error('Symbol not found'))
    }

    return this.returnGood<ExchangeInfo>(timeProfile)(info)
  }

  async getAllExchangeInfo(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<(ExchangeInfo & { pair: string })[]>> {
    if (this.usdm) {
      if (!this.derivativesClient) {
        return this.errorClient(timeProfile)
      }

      timeProfile =
        (await this.checkLimits('getInstruments', undefined, timeProfile)) ||
        timeProfile
      timeProfile = this.startProfilerTime(timeProfile, 'exchange')

      // Kraken USDM linear futures use PF prefix
      const symbolPrefix = 'PF'

      return this.derivativesClient
        .getInstruments()
        .then((result) => {
          timeProfile = this.endProfilerTime(timeProfile, 'exchange')

          if (result.result !== 'success' || !result.instruments) {
            throw new Error(
              `Failed to get all instruments. Result: ${result.result || 'undefined'}, Instruments: ${!!result.instruments}`,
            )
          }

          const infos: (ExchangeInfo & { pair: string })[] = result.instruments
            .filter((i) => i.tradeable && i.symbol.startsWith(symbolPrefix))
            .map((instrument) => {
              const tick = instrument.tickSize || 1
              const priceAssetPrecision =
                tick < 1 ? Math.ceil(-Math.log10(tick)) : 0
              const basePrecision =
                typeof instrument.contractValueTradePrecision === 'number'
                  ? instrument.contractValueTradePrecision === 0
                    ? 1
                    : Math.pow(10, -instrument.contractValueTradePrecision)
                  : 0.0001
              return {
                wsCode: `${instrument.base}/${instrument.quote}`,
                code: instrument.symbol,
                pair: `${instrument.base}-${instrument.quote}`,
                // Authoritative class from Kraken Futures `category` (undefined
                // => main-app defaults to crypto). No heuristics.
                assetClass: krakenFuturesAssetClass(
                  (instrument as unknown as { category?: string }).category,
                ),
                baseAsset: {
                  name: instrument.base || '',
                  minAmount: basePrecision,
                  maxAmount: instrument.maxPositionSize || 999999999,
                  step: basePrecision,
                  maxMarketAmount: instrument.maxPositionSize || 999999999,
                },
                quoteAsset: {
                  name: instrument.quote,
                  minAmount: instrument.contractSize || 1,
                },
                maxOrders: 200,
                priceAssetPrecision,
              }
            })

          // Remove duplicates and update symbol maps
          const uniqueInfos = [
            ...new Map(infos.map((info) => [info.pair, info])).values(),
          ]

          // Update symbol maps for futures
          // Use info.symbol (e.g., "PF_XBTUSD") as the Kraken format because that's what API calls expect
          // Use info.pair (e.g., "BTC-USD") as our normalized format
          this.symbolMapper.updateMaps(
            uniqueInfos.map((info) => ({
              pair: info.pair,
              code: info.code,
            })),
          )

          return this.returnGood<(ExchangeInfo & { pair: string })[]>(
            timeProfile,
          )(uniqueInfos)
        })
        .catch(
          this.handleKrakenErrors(
            this.getAllExchangeInfo,
            this.endProfilerTime(timeProfile, 'exchange'),
          ),
        )
    }

    if (!this.spotClient) {
      return this.errorClient(timeProfile)
    }

    timeProfile =
      (await this.checkLimits('getAssetPairs', undefined, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')

    try {
      // First, get asset info to map Kraken asset names to actual names
      const assetInfoResult = await this.spotClient.getAssetInfo()

      // Tokenized-equity ("xStocks") assets (`AAPLx`, `AAPLSPV`) are not in
      // the default Assets list either; without them every tokenized pair
      // base fell through to the fallback. Their key equals their altname, so
      // mapping them changes no resolved name. Crypto entries are spread last
      // so they always win a key clash.
      let tokenizedAssets: typeof assetInfoResult.result = {}
      if (
        process.env.KRAKEN_XSTOCKS_ENABLED !== 'false' &&
        process.env.KRAKEN_ENV !== 'demo'
      ) {
        try {
          const tok = await this.spotClient.getAssetInfo({
            aclass: 'tokenized_asset',
          })
          if (tok.result && !tok.error?.length) tokenizedAssets = tok.result
        } catch (error) {
          Logger.warn(
            `Failed to get Kraken tokenized asset info: ${error.message}`,
          )
        }
      }

      if (assetInfoResult.result) {
        this.symbolMapper.updateAssets({
          ...tokenizedAssets,
          ...assetInfoResult.result,
        })
      }
    } catch (error) {
      Logger.warn(`Failed to get Kraken asset info: ${error.message}`)
    }

    return this.spotClient
      .getAssetPairs()
      .then(async (result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')

        if (!result.result || result.error?.length) {
          throw new Error(result.error?.[0] || 'Failed to get asset pairs')
        }

        // Tokenized-equity ("xStocks") pairs are NOT returned by the default
        // AssetPairs call — they require the `aclass: 'tokenized_asset'` param
        // (note: AssetPairs uses `aclass`; every OTHER Kraken call uses
        // `asset_class`). Additive + flag-gated (default ON) and skipped in
        // demo/testnet, so ordinary crypto spot pairs are never affected.
        // A tokenized entry is tagged assetClass 'etf' | 'stock'; crypto
        // entries stay untagged (undefined => main-app treats as crypto).
        const xstocksEnabled =
          process.env.KRAKEN_XSTOCKS_ENABLED !== 'false' &&
          process.env.KRAKEN_ENV !== 'demo'
        // Same shape as the default AssetPairs `result.result` entries.
        const tokenizedPairs: typeof result.result = {}
        if (xstocksEnabled) {
          try {
            const tokenizedResult = await this.spotClient!.getAssetPairs({
              // `aclass` is the AssetPairs-specific param name; the lib types
              // AssetPairs as `aclass_base`, so pass through a cast (SpotClient
              // serializes arbitrary params verbatim).
              aclass: 'tokenized_asset',
            } as Parameters<typeof this.spotClient.getAssetPairs>[0])
            if (tokenizedResult.result && !tokenizedResult.error?.length) {
              // Kraken lists EACH xStock twice: the `…x` pair and an `…SPV`
              // twin with its own altname (a different instrument, see
              // collapseKrakenTokenizedPairs). Keep one entry per market, keyed
              // by altname, so pairDb gets no `…SPV-USD` duplicates.
              Object.assign(
                tokenizedPairs,
                collapseKrakenTokenizedPairs(tokenizedResult.result),
              )
            }
          } catch (error) {
            Logger.warn(
              `Failed to get Kraken tokenized asset pairs: ${error.message}`,
            )
          }
        }
        const tokenizedCodes = new Set(Object.keys(tokenizedPairs))

        const infos: (ExchangeInfo & { pair: string })[] = Object.entries({
          ...result.result,
          ...tokenizedPairs,
        }).map(([code, pairInfo]) => {
          const isTokenized = tokenizedCodes.has(code)
          // Tokenized bases (e.g. "AAPLx", "BRK.Bx") are already display-ready
          // — do NOT run them through the crypto asset-name map. Crypto pairs
          // keep the existing mapping (XXBT -> BTC, ZUSD -> USD).
          const base = isTokenized
            ? pairInfo.base || ''
            : this.symbolMapper.getActualAssetName(pairInfo.base || '')
          const quote = this.symbolMapper.getActualAssetName(
            pairInfo.quote || '',
          )
          const tick = parseFloat(pairInfo.tick_size || '1')
          const priceAssetPrecision =
            tick < 1 ? Math.ceil(-Math.log10(tick)) : 0
          // Strip the trailing `x` tokenized marker for the ETF lookup
          // (keep the dot for "BRK.Bx" -> "BRK.B").
          const underlying = base.endsWith('x') ? base.slice(0, -1) : base
          return {
            code,
            wsCode: `${base}/${quote}`,
            pair: `${base}-${quote}`,
            ...(isTokenized
              ? {
                  assetClass: (KRAKEN_XSTOCK_ETFS.has(underlying)
                    ? 'etf'
                    : 'stock') as ExchangeInfo['assetClass'],
                }
              : {}),
            baseAsset: {
              name: base,
              minAmount: parseFloat(pairInfo.ordermin || '0'),
              maxAmount:
                Math.min(
                  pairInfo.long_position_limit,
                  pairInfo.short_position_limit,
                  0,
                ) || 0,
              step: Math.pow(10, -(pairInfo.lot_decimals || 8)),
              maxMarketAmount: 999999999,
            },
            quoteAsset: {
              name: quote,
              minAmount: +(pairInfo.costmin || 0),
              precision: pairInfo.pair_decimals,
            },
            maxOrders: 200,
            priceAssetPrecision,
          }
        })

        // Register which our-symbols are tokenized so per-pair calls inject
        // `asset_class` (replace-set each call).
        this.symbolMapper.setTokenized(
          infos
            .filter((info) => tokenizedCodes.has(info.code!))
            .map((info) => info.pair),
        )

        // Update symbol maps (code is always defined for Kraken pairs)
        // Aliases: the altname and the slash-less wsname, which is how Kraken
        // spells the pair on order rows (`descr.pair`).
        const pairRows: Record<string, { altname?: string; wsname?: string }> =
          { ...result.result, ...tokenizedPairs }
        this.symbolMapper.updateMaps(
          infos.map((info) => {
            const raw = pairRows[info.code!] || {}
            return {
              pair: info.pair,
              code: info.code!,
              aliases: [raw.altname, raw.wsname?.replace('/', '')].filter(
                (a): a is string => !!a,
              ),
            }
          }),
        )

        return this.returnGood<(ExchangeInfo & { pair: string })[]>(
          timeProfile,
        )(infos)
      })
      .catch(
        this.handleKrakenErrors(
          this.getAllExchangeInfo,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /**
   * What this account actually pays, from the PRIVATE `TradeVolume` endpoint.
   *
   * Best-effort by design. Every failure path returns "unknown" rather than an
   * error, and the caller then falls back to the published ladder's first rung
   * — i.e. exactly the behaviour that shipped before this existed. That matters
   * for more than tidiness: main-app's hourly fee sweep treats a hard failure
   * from `getAllUserFees` as evidence the API key is dead and counts it toward
   * disabling the key (`feeAuthFailures` / `feeAuthDisabled` in
   * `src/user/utils.ts`). Letting a TradeVolume hiccup surface as a failed fee
   * fetch would start switching off working Kraken keys.
   *
   * Pair-scoped, and authoritative: Kraken answers with the rate this account
   * actually pays on this pair — volume tier or negotiated alike — so no
   * client-side tier arithmetic is involved. The bulk sweep's counterpart is
   * `getAccountPairFees`, which batches the whole pair list the same way.
   */
  private async getAccountFees(
    krakenSymbol: string,
  ): Promise<KrakenAccountFees> {
    // No credentials — the keyless public client (cron pair sync, unauthenticated
    // callers) can never answer this, and must not pay for finding that out.
    if (!this.spotClient || !this.key || !this.secret) {
      return KRAKEN_ACCOUNT_FEES_UNKNOWN
    }

    const cacheKey = `${hashKrakenKey(this.key)}:${krakenSymbol ?? '*'}`
    const cached = krakenTradeVolumeCache.get(cacheKey)
    if (cached && Date.now() - cached.ts < KRAKEN_TRADE_VOLUME_TTL) {
      return { taker: cached.taker, maker: cached.maker }
    }

    try {
      await this.checkLimits('getTradingVolume', krakenSymbol)
      const res = await this.spotClient.getTradingVolume(
        krakenSymbol ? { pair: krakenSymbol } : {},
      )
      if (!res.result || res.error?.length) {
        throw new Error(res.error?.[0] || 'Failed to get trade volume')
      }

      // Kraken echoes the pair back under its own name, which is not always the
      // string we asked with. Prefer an exact match, then fall back to the sole
      // entry — a pair-scoped call only ever describes one pair.
      const pick = (
        map: Record<string, { fee: string }> | undefined,
      ): number | null => {
        if (!map || !krakenSymbol) {
          return null
        }
        const entry =
          map[krakenSymbol] ??
          (Object.keys(map).length === 1 ? map[Object.keys(map)[0]] : undefined)
        const percent = Number(entry?.fee)
        return Number.isFinite(percent) ? percent / 100 : null
      }

      const fees: KrakenAccountFees = {
        taker: pick(res.result.fees),
        maker: pick(res.result.fees_maker),
      }
      krakenTradeVolumeCache.set(cacheKey, { ...fees, ts: Date.now() })
      return fees
    } catch (error) {
      // Cache the miss too, so a key without the permission (or an account
      // Kraken refuses this endpoint for) does not re-ask on every pair of
      // every sweep. It re-probes once the TTL lapses.
      krakenTradeVolumeCache.set(cacheKey, {
        ...KRAKEN_ACCOUNT_FEES_UNKNOWN,
        ts: Date.now(),
      })
      Logger.warn(
        // The SDK wraps a Kraken-level rejection (HTTP 200 + non-empty
        // `error`) as `{code: 200, message: statusText, body: response.data}`
        // — so `.message` is literally "OK" and the REAL reason ("EGeneral:
        // Permission denied", "EAPI:Invalid key", …) lives in `body.error`.
        // Logging `.message` made the first day of this fallback undiagnosable.
        `Kraken trade volume lookup failed for account ${hashKrakenKey(this.key)}, falling back to the published fee ladder: ${
          (error as { body?: { error?: string[] } })?.body?.error?.join('; ') ||
          (error?.message && error.message !== 'OK'
            ? error.message
            : safeStringify(error).slice(0, 200))
        }`,
      )
      return KRAKEN_ACCOUNT_FEES_UNKNOWN
    }
  }

  /**
   * The account's ACTUAL rate for each requested pair, from pair-scoped
   * `TradeVolume` calls in chunks. This is the only way Kraken exposes what
   * an account actually pays (see `krakenPairFeeMapCache`); the published
   * ladder's first rung is the fallback for any pair this cannot answer.
   *
   * Same best-effort contract as `getAccountFees`: every failure degrades to
   * an empty (or partial) map, never an error — a TradeVolume problem must not
   * surface as a failed fee fetch (main-app's sweep counts those toward
   * disabling the key). A failed chunk is skipped, not fatal: chunks are
   * independent, and one bad pair name must not cost the other 650 pairs
   * their real rate. Tokenized (xStock) pairs are deliberately NOT batched —
   * they live in a different asset class that TradeVolume may refuse, and
   * refusing a chunk of 50 over one of them is the poisoning this avoids.
   */
  private async getAccountPairFees(
    pairInfos: Record<string, { fees?: number[][]; fees_maker?: number[][] }>,
  ): Promise<Map<string, { taker: number | null; maker: number | null }>> {
    const out = new Map<
      string,
      { taker: number | null; maker: number | null }
    >()
    const krakenPairs = Object.keys(pairInfos)
    if (!this.spotClient || !this.key || !this.secret || !krakenPairs.length) {
      return out
    }

    // Ask about ONE pair per published fee CLASS, not all ~1600.
    //
    // Kraken bills per schedule, not per pair: every pair sharing a published
    // ladder bills an account the same way, which is why a real account's fees
    // collapse to a handful of distinct (taker, maker) pairs — measured on
    // production accounts: 3 to 5 groups covering all 1614 pairs, matching the
    // published classes (standard crypto, the 0.20/0.20 class, the stablecoin
    // class, and so on).
    //
    // Asking per pair cost 33 chunked calls per account. Kraken paces private
    // REST per API KEY (counter ~15-20, decay ~0.5/s), so that is ~66s per
    // account and ~59 MINUTES across 54 connections — longer than the hourly
    // sweep's own period, so passes overlapped and accounts late in the
    // iteration stopped being refreshed at all. It was invisible until the
    // #543 lockout fix, because before that TradeVolume was failing FAST and
    // never paying the pacing cost.
    //
    // One representative per class is 1-2 calls instead of 33, and the answer
    // is the venue's own for every pair it is applied to — the grouping key is
    // Kraken's published ladder, so two pairs share a representative only when
    // Kraken itself puts them on the same schedule.
    const classOf = (p: string) => {
      const i = pairInfos[p]
      return JSON.stringify([i?.fees ?? null, i?.fees_maker ?? null])
    }
    const representatives = new Map<string, string>()
    const members = new Map<string, string[]>()
    for (const p of krakenPairs) {
      const k = classOf(p)
      if (!representatives.has(k)) {
        representatives.set(k, p)
        members.set(k, [])
      }
      members.get(k)!.push(p)
    }
    const probePairs = [...representatives.values()]

    const cacheKey = `${hashKrakenKey(this.key)}:pairmap`
    const cached = krakenPairFeeMapCache.get(cacheKey)
    if (cached && Date.now() - cached.ts < KRAKEN_TRADE_VOLUME_TTL) {
      return cached.map
    }

    let failures = 0
    for (let i = 0; i < probePairs.length; i += KRAKEN_TRADE_VOLUME_CHUNK) {
      const chunk = probePairs.slice(i, i + KRAKEN_TRADE_VOLUME_CHUNK)
      try {
        await this.checkLimits('getTradingVolume')
        const res = await this.spotClient.getTradingVolume({
          pair: chunk.join(','),
        })
        if (!res.result) {
          failures++
          continue
        }
        const takers = res.result.fees ?? {}
        const makers = res.result.fees_maker ?? {}
        for (const p of chunk) {
          const t = Number(takers[p]?.fee)
          const m = Number(makers[p]?.fee)
          if (Number.isFinite(t) || Number.isFinite(m)) {
            const rate = {
              taker: Number.isFinite(t) ? t / 100 : null,
              maker: Number.isFinite(m) ? m / 100 : null,
            }
            // The answer is for this pair's whole published class.
            for (const member of members.get(classOf(p)) ?? [p]) {
              out.set(member, rate)
            }
          }
        }
      } catch (error) {
        failures++
        if (failures === 1) {
          Logger.warn(
            `Kraken pair-scoped trade volume failed for account ${hashKrakenKey(this.key)} (chunk ${i / KRAKEN_TRADE_VOLUME_CHUNK + 1}), affected pairs fall back to the ladder: ${
              (error as { body?: { error?: string[] } })?.body?.error?.join(
                '; ',
              ) ||
              (error?.message && error.message !== 'OK'
                ? error.message
                : safeStringify(error).slice(0, 200))
            }`,
          )
        }
      }
    }
    // Cache partial and even empty results: a key that cannot answer (missing
    // permission) must not re-ask 14 times per pair-sweep every 10 minutes.
    krakenPairFeeMapCache.set(cacheKey, { map: out, ts: Date.now() })
    return out
  }

  async getUserFees(
    symbol: string,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<UserFee>> {
    if (this.usdm) {
      // Kraken Futures has different fee structure, using defaults
      return this.returnGood<UserFee>(timeProfile)({
        maker: 0.0002, // 0.02%
        taker: 0.0005, // 0.05%
      })
    }

    if (!this.spotClient) {
      return this.errorClient(timeProfile)
    }

    timeProfile =
      (await this.checkLimits('getAssetPairs', symbol, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')

    const krakenSymbol = await this.toKrakenSymbol(symbol)

    return this.spotClient
      .getAssetPairs({
        pair: krakenSymbol,
        // xStocks are absent from the default AssetPairs — without the `aclass`
        // filter this returns nothing for them, so the fee lookup threw
        // "Pair not found" → main-app surfaced "User fee not found".
        ...(this.symbolMapper.isTokenized(symbol)
          ? { aclass: 'tokenized_asset' }
          : {}),
      } as Parameters<typeof this.spotClient.getAssetPairs>[0])
      .then(async (result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')

        if (!result.result || result.error?.length) {
          throw new Error(result.error?.[0] || 'Failed to get asset pairs')
        }

        const pairInfo = result.result[krakenSymbol]
        if (!pairInfo) {
          throw new Error(`Pair ${symbol} not found`)
        }

        // `AssetPairs` publishes the whole tier ladder — `[[volume, percent], …]`
        // e.g. [[0, 0.40], [50000, 0.35], …] — but says nothing about WHICH rung
        // this account is on. Reading `fees[0]` therefore charged every user the
        // lowest-volume tier. Ask the account's own schedule and use that; the
        // ladder's first rung is now only the answer for a caller we cannot
        // identify.
        const account = await this.getAccountFees(krakenSymbol)

        const fee: UserFee = {
          taker: account.taker ?? krakenLadderFee(pairInfo.fees, null, 0.26),
          maker:
            account.maker ?? krakenLadderFee(pairInfo.fees_maker, null, 0.16),
          // `venue` only when Kraken actually answered for this account.
          source: account.taker != null ? 'venue' : 'ladder',
        }

        return this.returnGood<UserFee>(timeProfile)(fee)
      })
      .catch(
        this.handleKrakenErrors(
          this.getUserFees,
          symbol,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async getAllUserFees(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<(UserFee & { pair: string })[]>> {
    if (this.usdm) {
      // Return default fees for futures
      const allPairsResult = await this.getAllExchangeInfo(timeProfile)
      if (allPairsResult.status !== StatusEnum.ok) {
        return allPairsResult
      }

      const fees: (UserFee & { pair: string })[] = allPairsResult.data.map(
        (info) => ({
          pair: info.pair,
          maker: 0.0002,
          taker: 0.0005,
        }),
      )

      return this.returnGood<(UserFee & { pair: string })[]>(timeProfile)(fees)
    }

    if (!this.spotClient) {
      return this.errorClient(timeProfile)
    }

    timeProfile =
      (await this.checkLimits('getAssetPairs', undefined, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')

    return this.spotClient
      .getAssetPairs()
      .then(async (result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')

        if (!result.result || result.error?.length) {
          throw new Error(result.error?.[0] || 'Failed to get asset pairs')
        }

        // xStocks aren't in the default AssetPairs, so their fees were missing
        // from the map → "User fee not found" for any Kraken stock pair. Fetch
        // the tokenized universe too (one entry per market, same as
        // getAllExchangeInfo). Additive + flag-gated; never affects crypto.
        const tokenizedPairs: typeof result.result = {}
        if (
          process.env.KRAKEN_XSTOCKS_ENABLED !== 'false' &&
          process.env.KRAKEN_ENV !== 'demo'
        ) {
          try {
            const tok = await this.spotClient!.getAssetPairs({
              aclass: 'tokenized_asset',
            } as Parameters<typeof this.spotClient.getAssetPairs>[0])
            if (tok.result && !tok.error?.length) {
              Object.assign(
                tokenizedPairs,
                collapseKrakenTokenizedPairs(tok.result),
              )
            }
          } catch (error) {
            Logger.warn(`Failed to get Kraken tokenized fees: ${error.message}`)
          }
        }

        // The account's ACTUAL per-pair rates, straight from Kraken. The
        // pair-scoped TradeVolume batch is authoritative for both volume-tier
        // and negotiated rates — Kraken does the tier arithmetic, not us. Any
        // pair the batch could not answer (tokenized pairs, a failed chunk,
        // no credentials) falls back to the published ladder's FIRST rung,
        // which is byte-for-byte the pre-1.20.3 behaviour. Deliberately no
        // client-side ladder-by-volume interpolation: it duplicated arithmetic
        // Kraken already performs, and could only ever fire in the narrow case
        // where a chunk failed but a pairless call worked.
        const pairFees = await this.getAccountPairFees(result.result)

        const fees: (UserFee & { pair: string })[] = Object.entries({
          ...result.result,
          ...tokenizedPairs,
        }).map(([pairKey, pairInfo]) => {
          const exact = pairFees.get(pairKey)
          const takerFee =
            exact?.taker ?? krakenLadderFee(pairInfo.fees, null, 0.26)
          const makerFee =
            exact?.maker ?? krakenLadderFee(pairInfo.fees_maker, null, 0.16)
          const source: UserFee['source'] =
            exact?.taker != null ? 'venue' : 'ladder'
          const base = this.symbolMapper.getActualAssetName(pairInfo.base || '')
          const quote = this.symbolMapper.getActualAssetName(
            pairInfo.quote || '',
          )
          return {
            pair: `${base}-${quote}`,
            maker: makerFee,
            taker: takerFee,
            source,
          }
        })

        return this.returnGood<(UserFee & { pair: string })[]>(timeProfile)(
          fees,
        )
      })
      .catch(
        this.handleKrakenErrors(
          this.getAllUserFees,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async getCandles(
    symbol: string,
    interval: ExchangeIntervals,
    from?: number,
    to?: number,
    count?: number,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<CandleResponse[]>> {
    if (this.usdm) {
      if (!this.derivativesClient) {
        return this.errorClient(timeProfile)
      }

      const merged = futuresMergedFrom[interval]
      if (merged) {
        const { base, step, baseStep } = merged
        return readMergedCandles({
          from,
          to,
          maxBars: from ? undefined : count || 200,
          step,
          baseStep,
          pageSize: FUTURES_CANDLE_PAGE_SIZE,
          timeProfile,
          read: (start, end, profile) =>
            this.getCandles(symbol, base, start, end, undefined, profile),
          done: (candles, profile) =>
            this.returnGood<CandleResponse[]>(profile)(candles),
        })
      }

      const krakenSymbol = await this.toKrakenSymbol(symbol)

      timeProfile =
        (await this.checkLimits('getCandles', symbol, timeProfile)) ||
        timeProfile
      timeProfile = this.startProfilerTime(timeProfile, 'exchange')

      // `trade` candles, like every other venue's klines and like the live
      // `candles_trade_*` feed the price connector archives. `mark` candles
      // carry no volume (always 0) and mark prices, so a series backfilled
      // here and extended by the live feed mixed two price sources, and every
      // volume-based indicator read 0 over the backfilled part.
      return this.derivativesClient
        .getCandles({
          tickType: 'trade',
          symbol: krakenSymbol,
          resolution: interval as FuturesGetCandlesParams['resolution'],
          from: from ? Math.floor(from / 1000) : undefined,
          to: to ? Math.floor(to / 1000) : undefined,
          count,
        })
        .then((result) => {
          timeProfile = this.endProfilerTime(timeProfile, 'exchange')

          if (!result.candles) {
            throw new Error(
              `Failed to get candles. Candles: ${!!result.candles}`,
            )
          }

          const candles: CandleResponse[] = result.candles.map((candle) => ({
            time: new Date(candle.time).getTime(),
            open: candle.open.toString(),
            high: candle.high.toString(),
            low: candle.low.toString(),
            close: candle.close.toString(),
            volume: candle.volume.toString(),
          }))

          return this.returnGood<CandleResponse[]>(timeProfile)(candles)
        })
        .catch(
          this.handleKrakenErrors(
            this.getCandles,
            symbol,
            interval,
            from,
            to,
            count,
            this.endProfilerTime(timeProfile, 'exchange'),
          ),
        )
    }

    if (!this.spotClient) {
      return this.errorClient(timeProfile)
    }

    // `intervalMap` is a unit conversion, not a statement of what Kraken spot
    // serves: it maps 3m/2h/8h to 3/120/480, none of which /0/public/OHLC
    // accepts, so those three were rejected with `EGeneral:Invalid arguments`
    // for every symbol and every window (bug #709). Kraken can still produce
    // those bars — each is an exact multiple of a supported interval — so ask
    // for the base it does serve and aggregate up.
    const source = krakenSpotCandleSource(interval)
    if (!source) {
      // Unreachable with today's ExchangeIntervals, and deliberately so: a
      // twelfth interval must fail here, once, rather than as a venue rejection
      // repeated per window across every egress node. Returning before the
      // request also keeps it out of `handleKrakenErrors`' retry ladder.
      return this.returnBad(timeProfile)(
        new KrakenError(
          `Kraken spot does not support the ${interval} candle interval`,
          '400',
        ),
      )
    }

    // Kraken always answers with the ~720 most recent candles — `since` cannot
    // page backwards — so a window that ends before that horizon is guaranteed
    // to filter down to nothing below. It used to cost one public
    // (per-egress-IP) request per window, per node, per caller retry to learn
    // that, which is the budget `EGeneral:Too many requests` is the exhaustion
    // of. Answer it from here instead, with the same empty OK the request
    // would have produced.
    if (krakenSpotWindowIsUnreachable(to, source.baseMinutes, Date.now())) {
      return this.returnGood<CandleResponse[]>(timeProfile)([])
    }

    timeProfile =
      (await this.checkLimits('getCandles', symbol, timeProfile)) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')

    return this.spotClient
      .getCandles({
        pair: await this.toKrakenSymbol(symbol),
        interval: source.baseMinutes as
          1 | 5 | 15 | 30 | 60 | 240 | 1440 | 10080 | 21600,
        since: from ? Math.floor(from / 1000) : undefined,
        ...this.xstockParams(symbol),
      })
      .then((result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')

        if (!result.result || result.error?.length) {
          throw new Error(result.error?.[0] || 'Failed to get candles')
        }

        const krakenPair = Object.keys(result.result)[0]
        const ohlcData = result.result[krakenPair]

        if (!Array.isArray(ohlcData)) {
          throw new Error('Invalid candle data format')
        }

        let candles: CandleResponse[] = ohlcData.map((candle) => ({
          time: candle[0] * 1000,
          open: candle[1],
          high: candle[2],
          low: candle[3],
          close: candle[4],
          volume: candle[6],
        }))

        // Roll the base interval up to the one that was asked for. No-op
        // (bucketMs 0) for the eight intervals Kraken serves natively, so their
        // response is byte-identical to before. Done BEFORE the range filter so
        // a bar is built from every base candle Kraken returned for it.
        candles = aggregateCandles(candles, source.bucketMs)

        // Filter by time range if specified
        if (from) {
          candles = candles.filter((c) => c.time >= from)
        }
        if (to) {
          candles = candles.filter((c) => c.time <= to)
        }

        // Limit count if specified
        if (count && candles.length > count) {
          candles = candles.slice(0, count)
        }

        return this.returnGood<CandleResponse[]>(timeProfile)(candles)
      })
      .catch(
        this.handleKrakenErrors(
          this.getCandles,
          symbol,
          interval,
          from,
          to,
          count,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async getFundingRateHistory(
    symbol: string,
    from?: number,
    to?: number,
    limit?: number,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<FundingRateResponse[]>> {
    if (!this.usdm || !this.derivativesClient) {
      // Kraken funding rates exist only for futures (derivatives).
      return this.usdm
        ? this.errorClient(timeProfile)
        : this.returnGood<FundingRateResponse[]>(timeProfile)([])
    }
    // Callers normally pass the Kraken futures code (e.g. PF_XBTUSD), but the
    // funding registry can also hold our normalized pair (BTC-USD), which the
    // API rejects with "Argument invalid: symbol". Our pairs always contain a
    // dash and futures codes never do, so convert only that form.
    const krakenSymbol = symbol.includes('-')
      ? await this.toKrakenSymbol(symbol)
      : symbol
    timeProfile =
      (await this.checkLimits(
        'getFundingRateHistory',
        krakenSymbol,
        timeProfile,
      )) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    // Kraken returns the full history (no time filter), ascending by timestamp.
    return this.derivativesClient
      .getHistoricalFundingRates({ symbol: krakenSymbol })
      .then((result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (!result.rates) {
          throw new Error('Failed to get funding rates')
        }
        return this.returnGood<FundingRateResponse[]>(timeProfile)(
          result.rates
            .map((r) => ({
              symbol,
              // relativeFundingRate is the fractional rate (vs absolute fundingRate)
              fundingRate: r.relativeFundingRate,
              fundingTime: new Date(r.timestamp).getTime(),
            }))
            .filter(
              (r) =>
                (from ? r.fundingTime >= +from : true) &&
                (to ? r.fundingTime <= +to : true),
            )
            .slice(-(limit ?? Infinity)),
        )
      })
      .catch(
        this.handleKrakenErrors(
          this.getFundingRateHistory,
          symbol,
          from,
          to,
          limit,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async getTrades(
    symbol: string,
    _fromId?: number,
    _startTime?: number,
    _endTime?: number,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<TradeResponse[]>> {
    if (this.usdm) {
      if (!this.derivativesClient) {
        return this.errorClient(timeProfile)
      }

      const krakenSymbol = await this.toKrakenSymbol(symbol)

      timeProfile =
        (await this.checkLimits('getTradeHistory', symbol, timeProfile)) ||
        timeProfile
      timeProfile = this.startProfilerTime(timeProfile, 'exchange')

      return this.derivativesClient
        .getTradeHistory({ symbol: krakenSymbol })
        .then((result) => {
          timeProfile = this.endProfilerTime(timeProfile, 'exchange')

          if (result.result !== 'success' || !result.history) {
            throw new Error(
              `Failed to get trades. Result: ${result.result || 'undefined'}, History: ${!!result.history}`,
            )
          }

          const trades: TradeResponse[] = result.history.map(
            (trade, index) => ({
              aggId: index.toString(),
              symbol,
              price: trade.price?.toString() || '0',
              quantity: trade.size?.toString() || '0',
              firstId: index,
              lastId: index,
              timestamp: new Date(trade.time || 0).getTime(),
            }),
          )

          return this.returnGood<TradeResponse[]>(timeProfile)(trades)
        })
        .catch(
          this.handleKrakenErrors(
            this.getTrades,
            symbol,
            _fromId,
            _startTime,
            _endTime,
            this.endProfilerTime(timeProfile, 'exchange'),
          ),
        )
    }

    if (!this.spotClient) {
      return this.errorClient(timeProfile)
    }

    timeProfile =
      (await this.checkLimits('getRecentTrades', symbol, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')

    return this.spotClient
      .getRecentTrades({
        pair: await this.toKrakenSymbol(symbol),
        ...this.xstockParams(symbol),
      })
      .then((result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')

        if (!result.result || result.error?.length) {
          throw new Error(result.error?.[0] || 'Failed to get trades')
        }

        const krakenPair = Object.keys(result.result)[0]
        const tradesData = result.result[krakenPair]

        if (!Array.isArray(tradesData)) {
          throw new Error('Invalid trades data format')
        }

        const trades: TradeResponse[] = tradesData.map((trade, index) => ({
          aggId: index.toString(),
          symbol,
          price: trade[0],
          quantity: trade[1],
          firstId: index,
          lastId: index,
          timestamp: Math.floor(trade[2] * 1000),
        }))

        return this.returnGood<TradeResponse[]>(timeProfile)(trades)
      })
      .catch(
        this.handleKrakenErrors(
          this.getTrades,
          symbol,
          _fromId,
          _startTime,
          _endTime,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  // ===========================
  // Futures-specific methods
  // ===========================

  /**
   * Change leverage for a futures symbol
   *
   * IMPORTANT - Kraken Leverage Handling:
   * Kraken Futures has a unique margin system:
   *
   * 1. ISOLATED MARGIN (with fixed leverage):
   *    - Call setLeverageSettings with maxLeverage parameter
   *    - Example: { symbol: 'PF_XBTUSD', maxLeverage: 10 }
   *    - This sets 10x leverage in isolated mode
   *
   * 2. CROSS MARGIN (dynamic leverage):
   *    - Call setLeverageSettings without maxLeverage (or pass undefined)
   *    - Example: { symbol: 'PF_XBTUSD' }
   *    - In cross margin mode, leverage is DYNAMICALLY calculated based on:
   *      * Your total account balance
   *      * Your position size
   *      * Market conditions
   *    - You cannot "set" a fixed leverage in cross mode
   *    - The system automatically uses maximum available leverage based on account equity
   *
   * 3. Sending Orders:
   *    - submitOrder() does NOT have a leverage parameter
   *    - Leverage must be set BEFORE placing orders using setLeverageSettings
   *    - The order will use whatever leverage/margin mode is currently configured
   *
   * See: https://docs.kraken.com/api/docs/futures-api/trading/set-leverage-setting
   */
  async futures_changeLeverage(
    symbol: string,
    leverage: number,
    _side?: PositionSide,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<number>> {
    if (!this.usdm) {
      return this.returnBad(timeProfile)(
        new Error('Leverage change only supported for futures'),
      )
    }

    if (!this.derivativesClient) {
      return this.errorClient(timeProfile)
    }

    const krakenSymbol = await this.toKrakenSymbol(symbol)
    const cacheKey = krakenLeveragePrefKey(this.key, krakenSymbol)

    // Skip the (rate-limited) API call when the isolated leverage is already known
    // to be set to this value. Don't spend a checkLimits token either.
    if (krakenLeveragePrefMatches(cacheKey, leverage)) {
      return this.returnGood<number>(timeProfile)(leverage)
    }

    timeProfile =
      (await this.checkLimits('setLeveragePreference', symbol, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')

    return this.derivativesClient
      .setLeverageSettings({
        symbol: krakenSymbol,
        maxLeverage: leverage,
      })
      .then((result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')

        if (result.result !== 'success') {
          throw new Error(
            `Failed to set leverage. Result: ${result.result || 'undefined'}, Error: ${result.error || 'none'}`,
          )
        }

        krakenLeveragePrefCache.set(cacheKey, {
          pref: leverage,
          ts: Date.now(),
        })
        return this.returnGood<number>(timeProfile)(leverage)
      })
      .catch(
        this.handleKrakenErrors(
          this.futures_changeLeverage,
          symbol,
          leverage,
          _side,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /**
   * Change margin type for a futures symbol
   *
   * Kraken handles margin type through the leverage setting:
   * - ISOLATED: Set by calling setLeverageSettings WITH maxLeverage
   * - CROSS: Set by calling setLeverageSettings WITHOUT maxLeverage
   *
   * This method calls setLeverageSettings appropriately based on margin type.
   */
  async futures_changeMarginType(
    symbol: string,
    margin: MarginType,
    leverage: number,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<MarginType>> {
    if (!this.usdm) {
      return this.returnBad(timeProfile)(
        new Error('Margin type change only supported for futures'),
      )
    }

    if (!this.derivativesClient) {
      return this.errorClient(timeProfile)
    }

    const krakenSymbol = await this.toKrakenSymbol(symbol)
    const cacheKey = krakenLeveragePrefKey(this.key, krakenSymbol)
    // Both changeMarginType and changeLeverage write the same leveragepreferences
    // setting, so they share one cache entry. Isolated => the maxLeverage value;
    // cross => the 'cross' sentinel (setLeverageSettings called without maxLeverage).
    const desiredPref: KrakenLeveragePref =
      margin === MarginType.ISOLATED ? leverage : 'cross'

    if (krakenLeveragePrefMatches(cacheKey, desiredPref)) {
      return this.returnGood<MarginType>(timeProfile)(margin)
    }

    timeProfile =
      (await this.checkLimits('setLeverageSettings', symbol, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')

    return this.derivativesClient
      .setLeverageSettings({
        symbol: krakenSymbol,
        // Pass maxLeverage only for isolated mode
        // For cross margin, omit maxLeverage to enable dynamic leverage
        maxLeverage: margin === MarginType.ISOLATED ? leverage : undefined,
      })
      .then((result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')

        if (result.result !== 'success') {
          throw new Error(
            `Failed to set margin type. Result: ${result.result || 'undefined'}, Error: ${result.error || 'none'}`,
          )
        }

        krakenLeveragePrefCache.set(cacheKey, {
          pref: desiredPref,
          ts: Date.now(),
        })
        return this.returnGood<MarginType>(timeProfile)(margin)
      })
      .catch(
        this.handleKrakenErrors(
          this.futures_changeMarginType,
          symbol,
          margin,
          leverage,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async futures_getHedge(
    _symbol?: string,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<boolean>> {
    // Kraken Futures uses a one-way / netting position model (a single net
    // position per contract; orders carry no positionSide). It does not
    // support hedge mode, so always report one-way. Reporting `true` here
    // permanently blocked neutral futures grid bots ("Bot cannot run in
    // hedge mode").
    return this.returnGood<boolean>(timeProfile)(false)
  }

  async futures_setHedge(
    _value: boolean,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<boolean>> {
    // Hedge mode cannot be enabled on Kraken Futures (one-way / netting only),
    // so the account stays in one-way mode regardless of the requested value.
    return this.returnGood<boolean>(timeProfile)(false)
  }

  async futures_leverageBracket(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<LeverageBracket[]>> {
    if (!this.usdm) {
      return this.returnBad(timeProfile)(
        new Error('Leverage brackets only available for futures'),
      )
    }

    if (!this.derivativesClient) {
      return this.errorClient(timeProfile)
    }

    // Kraken Futures doesn't provide a detailed leverage bracket API
    // Return default structure
    const brackets: LeverageBracket[] = [
      {
        symbol: '',
        leverage: 50,
        step: 1,
        min: 0,
      },
    ]

    return this.returnGood<LeverageBracket[]>(timeProfile)(brackets)
  }

  /**
   * The account's leverage preferences, keyed by upper-cased Kraken symbol.
   *
   * `GET /derivatives/api/v3/leveragepreferences` lists only contracts with an
   * isolated preference set (`maxLeverage`); anything absent is cross. A
   * failure returns `null` so callers can tell "unknown" from "cross" — the
   * two are not the same thing and only one of them is safe to assert.
   * Read-only; never written into `krakenLeveragePrefCache`, whose contract is
   * "last state WE confirmed by writing".
   */
  private async futures_readLeveragePrefs(timeProfile: TimeProfile): Promise<{
    prefs: Map<string, KrakenLeveragePref> | null
    timeProfile: TimeProfile
  }> {
    if (!this.derivativesClient) {
      return { prefs: null, timeProfile }
    }
    timeProfile =
      (await this.checkLimits(
        'getLeveragePreferences',
        undefined,
        timeProfile,
      )) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    try {
      const result = await this.derivativesClient.getLeverageSettings()
      timeProfile = this.endProfilerTime(timeProfile, 'exchange')
      if (result.result !== 'success') {
        return { prefs: null, timeProfile }
      }
      const prefs = new Map<string, KrakenLeveragePref>()
      for (const p of result.leveragePreferences ?? []) {
        const max = +(p.maxLeverage ?? 0)
        prefs.set(
          `${p.symbol ?? ''}`.toUpperCase(),
          Number.isFinite(max) && max > 0 ? max : 'cross',
        )
      }
      return { prefs, timeProfile }
    } catch (e) {
      timeProfile = this.endProfilerTime(timeProfile, 'exchange')
      Logger.warn(
        `Kraken leverage preferences unavailable, positions will not carry a leverage: ${safeStringify(e).slice(0, 200)}`,
      )
      return { prefs: null, timeProfile }
    }
  }

  async futures_getPositions(
    symbol?: string,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<PositionInfo[]>> {
    if (!this.usdm) {
      return this.returnBad(timeProfile)(
        new Error('Positions only available for futures'),
      )
    }

    if (!this.derivativesClient) {
      return this.errorClient(timeProfile)
    }

    timeProfile =
      (await this.checkLimits('getOpenPositions', symbol, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')

    return this.derivativesClient
      .getOpenPositions()
      .then(async (result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')

        if (result.result !== 'success' || !result.openPositions) {
          throw new Error(
            `Failed to get positions. Result: ${result.result || 'undefined'}, OpenPositions: ${!!result.openPositions}`,
          )
        }

        let positions = result.openPositions
        if (symbol) {
          const krakenSymbol = await this.toKrakenSymbol(symbol)
          positions = positions.filter((p) => p.symbol === krakenSymbol)
        }

        // One read covers every contract on the account; skip it when there
        // is nothing to label.
        let prefs: Map<string, KrakenLeveragePref> | null = null
        if (positions.length > 0) {
          const read = await this.futures_readLeveragePrefs(timeProfile)
          prefs = read.prefs
          timeProfile = read.timeProfile
        }

        const positionInfos: PositionInfo[] = []
        for (const pos of positions) {
          positionInfos.push(
            this.futures_convertPosition({
              symbol: await this.futuresRowSymbol(pos.symbol || '', symbol),
              side: pos.side,
              size: pos.size,
              price: pos.price,
              unrealizedFunding: pos.unrealizedFunding,
              // No entry in the preference list = no isolated preference =
              // cross. A failed read is `undefined` — unknown, not cross.
              leveragePref:
                prefs === null
                  ? undefined
                  : (prefs.get(`${pos.symbol ?? ''}`.toUpperCase()) ?? 'cross'),
            }),
          )
        }
        return {
          ...this.returnGood<PositionInfo[]>(timeProfile)(positionInfos),
          // An empty list is also true for a contract no longer listed.
          removedContracts: true,
        }
      })
      .catch(
        this.handleKrakenErrors(
          this.futures_getPositions,
          symbol,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }
}

export default KrakenExchange

// Type guard to ensure proper type inference
type OrderSideType = 'BUY' | 'SELL'
