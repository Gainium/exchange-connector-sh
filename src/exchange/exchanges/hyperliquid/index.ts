import AbstractExchange, {
  type BookTicker,
  Exchange,
} from '../../abstractExchange'
import { noBookTicker, toBookTicker } from '../bookTicker'
import {
  AllPricesResponse,
  BaseReturn,
  CandleResponse,
  FundingRateResponse,
  CommonOrder,
  ExchangeInfo,
  ExchangeIntervals,
  FreeAsset,
  WalletBalance,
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
import * as hl from '@nktkas/hyperliquid'
import { MONTH_STEP_MS } from '../../helpers/candleMonth'
import { readMergedCandles } from '../../helpers/mergedCandles'
import { normalizeOrderFees, type OrderFeeFields } from '../../helpers/orderFee'
import { collectOrderFills, fillHistoryCovers } from './orderFills'
import { getWalletAddress } from '@nktkas/hyperliquid/signing'
import { unknownPermissions } from '../../helpers/keyPermissions'
import limitHelper from './limit'
import { makeSharedNonce } from './nonce'
import { Logger } from '@nestjs/common'
import { sleep } from '../../../utils/sleepUtils'
import { IdMute, IdMutex } from '../../../utils/mutex'
import { safeStringify } from '../../../utils/redact'
import { splitDashedPair } from '../../helpers/symbolCodec'

type OrderResponseMissing = {
  status: 'unknownOid'
}

type OrderResponseFound = {
  status: 'order'
  order: {
    order: {
      coin: string
      side: string
      limitPx: string
      sz: string
      oid: number
      timestamp: number
      triggerCondition: string
      isTrigger: boolean
      triggerPx: string
      children: unknown[]
      isPositionTpsl: boolean
      reduceOnly: boolean
      orderType: string
      origSz: string
      tif: string
      cloid: string | null
    }
    status:
      | 'open'
      | 'filled'
      | 'canceled'
      | 'rejected'
      | 'marginCanceled'
      | 'vaultWithdrawalCanceled'
      | 'openInterestCapCanceled'
      | 'selfTradeCanceled'
      | 'reduceOnlyCanceled'
      | 'siblingFilledCanceled'
      | 'delistedCanceled'
      | 'liquidatedCanceled'
      | 'scheduledCancel'
      | 'tickRejected'
      | 'minTradeNtlRejected'
      | 'perpMarginRejected'
      | 'reduceOnlyRejected'
      | 'badAloPxRejected'
      | 'iocCancelRejected'
      | 'badTriggerPxRejected'
      | 'marketOrderNoLiquidityRejected'
      | 'positionIncreaseAtOpenInterestCapRejected'
      | 'positionFlipAtOpenInterestCapRejected'
      | 'tooAggressiveAtOpenInterestCapRejected'
      | 'openInterestIncreaseRejected'
      | 'insufficientSpotBalanceRejected'
      | 'oracleRejected'
      | 'perpMaxPositionRejected'
    statusTimestamp: number
  }
}

type OrderResponse = OrderResponseMissing | OrderResponseFound

type PlaceOrderResponseScheduled = {
  status: 'ok'
  response: {
    type: 'order'
    data: {
      statuses: [
        {
          resting: {
            oid: number
          }
        },
      ]
    }
  }
}

type PalceOrderResponseError = {
  status: 'ok'
  response: {
    type: 'order'
    data: {
      statuses: [
        {
          error: string
        },
      ]
    }
  }
}

type PlaceOrderResponseFilled = {
  status: 'ok'
  response: {
    type: 'order'
    data: {
      statuses: [
        {
          filled: {
            totalSz: string
            avgPx: string
            oid: number
          }
        },
      ]
    }
  }
}

export type PlaceOrderResponse =
  | PlaceOrderResponseScheduled
  | PalceOrderResponseError
  | PlaceOrderResponseFilled

type CancelOrderResponseSuccess = {
  status: 'ok'
  response: {
    type: 'cancel'
    data: {
      statuses: ['success']
    }
  }
}

type CancelOrderResponseError = {
  status: 'ok'
  response: {
    type: 'cancel'
    data: {
      statuses: [
        {
          error: 'Order was never placed, already canceled, or filled.'
        },
      ]
    }
  }
}

type CancelOrderResponse = CancelOrderResponseSuccess | CancelOrderResponseError

const mutex = new IdMutex()

export class HyperliquidError extends Error {
  code: number

  constructor(message: string, code: number) {
    super(message)
    this.code = code
  }
}

type Market = 'spot' | 'futures'

/**
 * Hyperliquid spot tokens use deployer-chosen names that differ from the
 * canonical ticker the rest of the platform (and the user) thinks in.
 *
 * The dominant case is **Unit** (hyperunit.xyz): it bridges spot assets under
 * a `U`-prefixed name whose `fullName` is `Unit <Asset>` — `UBTC`/'Unit
 * Bitcoin', `UETH`/'Unit Ethereum', `USOL`/'Unit Solana', and any future one.
 * We display those under the stripped canonical ticker (`UBTC`→`BTC`).
 *
 * This is derived **authoritatively from Hyperliquid's own `spotMeta`**, not a
 * hand-maintained list: a token is normalized iff its `fullName` starts with
 * `'Unit '` AND its `name` starts with `'U'`. We strip exactly the leading
 * `U`. We never blanket-strip `U` (that would mangle real tickers `UP`, `UNI`,
 * `USDC`, `USDE`, whose `fullName` is not `Unit …`). New Unit assets normalize
 * automatically with zero code changes. See `buildTokenDisplayMap`.
 *
 * Guards: the stripped name must be a safe ident and must NOT collide with an
 * already-listed token of the same canonical name (`UPUMP`→`PUMP` collides
 * with the separately-listed `PUMP`) — collisions stay un-normalized so two
 * markets never share one pair string. `USDT0` (a wrapped-USDT quote whose
 * `fullName` is `USDT0`, not `Unit …`) keeps a small explicit alias to `USDT`.
 *
 * The map is rebuilt from `tokens` on every spot/futures `updateAssets`
 * refresh. It is seeded with the historically-hardcoded pair so behavior can
 * never regress below the old static table before the first fetch lands.
 */
const SAFE_TOKEN_IDENT = /^[A-Za-z0-9_.]{1,32}$/
/** Wrapped-stablecoin quotes that are not Unit tokens but should still show
 *  under their canonical ticker. Kept tiny and explicit. */
const QUOTE_TOKEN_ALIASES: Record<string, string> = { USDT0: 'USDT' }

function buildTokenDisplayMap(
  tokens: ReadonlyArray<{ name: string; fullName?: string | null }>,
): Map<string, string> {
  const rawNames = new Set(tokens.map((t) => t.name))
  // Pass 1: propose a canonical display name for every Unit-bridged token.
  const proposals: Array<[string, string]> = []
  const proposedCount = new Map<string, number>()
  for (const t of tokens) {
    if (
      (t.fullName ?? '').startsWith('Unit ') &&
      t.name.startsWith('U') &&
      t.name.length > 1
    ) {
      const stripped = t.name.slice(1)
      if (SAFE_TOKEN_IDENT.test(stripped) && !stripped.includes('..')) {
        proposals.push([t.name, stripped])
        proposedCount.set(stripped, (proposedCount.get(stripped) ?? 0) + 1)
      }
    }
  }
  const map = new Map<string, string>()
  // Pass 2: accept a proposal only when its canonical name doesn't collide
  // with an already-listed raw token OR with another Unit proposal.
  for (const [name, display] of proposals) {
    if (rawNames.has(display)) continue
    if ((proposedCount.get(display) ?? 0) > 1) continue
    map.set(name, display)
  }
  // Explicit wrapped-stablecoin quote aliases, collision-guarded the same way.
  for (const [from, to] of Object.entries(QUOTE_TOKEN_ALIASES)) {
    if (!rawNames.has(to) && !map.has(from)) map.set(from, to)
  }
  return map
}

/** Rebuilt on every spotMeta fetch (`updateAssets`). Seeded with the old
 *  static pair so a failed/late first fetch can't regress UBTC/USDT0. */
let tokenDisplayMap: Map<string, string> = new Map([
  ['UBTC', 'BTC'],
  ['USDT0', 'USDT'],
])
const aliasToken = (name: string): string => tokenDisplayMap.get(name) ?? name

/**
 * Hyperliquid HIP-3 builder dexes let third-party deployers register
 * arbitrary asset names. Names propagate into pair strings that flow
 * into Redis keys, file paths, URLs and similar surfaces — names with
 * '/', '..', spaces, control characters or non-ASCII are unsafe and
 * have been observed in the wild causing path-traversal-shaped pairs
 * (e.g. 'tndex:A B:C/../../../../../中'). We require alphanumerics
 * + '_' + '.' only, and explicitly reject '..' to block traversal.
 */
const SAFE_IDENT = /^[A-Za-z0-9_.]{1,32}$/
const isSafeIdent = (s: string): boolean =>
  SAFE_IDENT.test(s) && !s.includes('..')

export type FuturesAssetInfo = {
  /** Display pair used as the public identifier (e.g. 'BTC-USDC' or
   *  'F:TSLA-USDH' when collision-prefixed). */
  pair: string
  /** Wire identifier: 'BTC' for HL native, 'xyz:HYUNDAI' for builder dexes. */
  code: string
  /** HL asset index used for order placement / leverage updates. */
  assetIndex: number
  /** Quote/collateral asset name resolved from `collateralToken`. */
  quoteAsset: string
  /** null for HL native; builder dex name (e.g. 'xyz') otherwise. */
  dexName: string | null
  /** 0 for HL native; raw `deployerFeeScale` for builder dexes. */
  deployerFeeScale: number
  onlyIsolated: boolean
  szDecimals: number
  maxLeverage: number
  isDelisted: boolean
  marginTableId: number
  /** Authoritative asset class from Hyperliquid `perpCategories` (builder-dex
   *  TradFi perps: stocks/commodities/indices/fx/preipo). Undefined => crypto. */
  assetClass?: ExchangeInfo['assetClass']
}

/**
 * Map Hyperliquid's own `perpCategories` value to our normalized asset class.
 * This is Hyperliquid's authoritative classification of builder-dex (HIP-3)
 * TradFi perps — NOT a name heuristic. Hyperliquid lumps precious metals under
 * `commodities` (GOLD/SILVER/PLATINUM), which we keep verbatim (re-bucketing to
 * `metal` by ticker name would be a forbidden heuristic). `fx`/`FX` case varies
 * across dexes. `crypto` and anything unknown => undefined (defaults to crypto).
 */
const hyperliquidPerpCategoryToClass = (
  category?: string,
): ExchangeInfo['assetClass'] => {
  switch ((category ?? '').toLowerCase()) {
    case 'stocks':
    case 'preipo':
      return 'stock'
    case 'commodities':
      return 'commodity'
    case 'indices':
      return 'index'
    case 'fx':
      return 'forex'
    default:
      return undefined
  }
}

type RawPerpDex = {
  name: string
  fullName?: string
  deployer?: string
  oracleUpdater?: string | null
  feeRecipient?: string | null
  deployerFeeScale?: string
} | null

type RawPerpsUniverseEntry = {
  name: string
  szDecimals: number
  maxLeverage: number
  marginTableId: number
  isDelisted?: boolean
  onlyIsolated?: boolean
  marginMode?: string
}

type RawPerpsMeta = {
  universe: RawPerpsUniverseEntry[]
  marginTables?: Array<[number, unknown]>
  collateralToken?: number
}

export class HyperliquidAssets {
  static HyperliquidAssetsInstance: HyperliquidAssets
  static getInstance() {
    if (!HyperliquidAssets.HyperliquidAssetsInstance) {
      HyperliquidAssets.HyperliquidAssetsInstance = new HyperliquidAssets()
    }
    return HyperliquidAssets.HyperliquidAssetsInstance
  }

  private assetsSpot: Map<string, number> = new Map()
  private pairsSpot: Map<number, string> = new Map()
  private futuresByPair: Map<string, FuturesAssetInfo> = new Map()
  private futuresByCode: Map<string, string> = new Map()
  /** Builder-dex names with at least one listed market (HL native excluded). */
  private dexNames: Set<string> = new Set()
  /**
   * Builder dexes `dexNames` lacks because their market list failed to load.
   * `*` until a dex list has loaded at all.
   */
  private unlistedDexes: string[] = ['*']
  /** Canonical ticker → assetClass, derived from Hyperliquid's authoritative
   *  `perpCategories` (perps-only endpoint). Used to classify SPOT RWA/equity
   *  pairs (AAPL/TSLA/… tokenized stocks) that HL lists on spot but does not
   *  classify there — we cross-reference the perp classification by ticker. */
  private assetClassByBase: Map<string, ExchangeInfo['assetClass']> = new Map()
  private lastAssetClassFetch = 0
  private lastUpdateSpot = 0
  private lastUpdateFutures = 0
  private updateInterval = 20 * 60000
  private client: hl.InfoClient = new hl.InfoClient({
    transport: new hl.HttpTransport({
      isTestnet: process.env.HYPERLIQUIDENV === 'demo',
    }),
  })

  @IdMute(mutex, () => 'getCoinByPair')
  public async getCoinByPair(pair: string, market: Market) {
    if (market === 'futures') {
      const info = await this.getFuturesInfo(pair)
      return `${info?.assetIndex ?? 0}`
    }
    if (
      this.assetsSpot.size === 0 ||
      this.lastUpdateSpot + this.updateInterval < Date.now()
    ) {
      await this.updateAssets('spot')
    }
    return `${10000 + (this.assetsSpot.get(pair) ?? 0)}`
  }

  /** Ensure the spot token display map (`tokenDisplayMap`) is populated.
   *  Used by spot balance normalization, which reads clearinghouse state and
   *  never fetches spot meta itself, so it would otherwise see an unwarmed
   *  (seed-only) map right after boot. */
  public async ensureSpotAssets(): Promise<void> {
    if (
      this.assetsSpot.size === 0 ||
      this.lastUpdateSpot + this.updateInterval < Date.now()
    ) {
      await this.updateAssets('spot')
    }
  }

  /** Refresh the ticker→assetClass map from `perpCategories` (Hyperliquid's
   *  authoritative classifier). Cheap single call, cached like the other maps;
   *  the previous map is preserved on failure so spot classification degrades
   *  to "last known" rather than empty. */
  public async ensureAssetClasses(): Promise<void> {
    if (
      this.assetClassByBase.size > 0 &&
      this.lastAssetClassFetch + this.updateInterval > Date.now()
    ) {
      return
    }
    // perpCategories is a mainnet classifier; skip on demo.
    if (process.env.HYPERLIQUIDENV === 'demo') return
    try {
      await this.checkLimits('perpCategories', 20)
      const cats = (await this.client.transport.request('info', {
        type: 'perpCategories',
      })) as [string, string][]
      if (Array.isArray(cats) && cats.length > 0) {
        const m = new Map<string, ExchangeInfo['assetClass']>()
        for (const [code, cat] of cats) {
          // Strip any builder-dex prefix ('xyz:AAPL' → 'AAPL').
          const base = code.includes(':')
            ? code.slice(code.indexOf(':') + 1)
            : code
          const cls = hyperliquidPerpCategoryToClass(cat)
          if (cls) m.set(base, cls)
        }
        this.assetClassByBase = m
        this.lastAssetClassFetch = Date.now()
      }
    } catch (e) {
      Logger.warn(
        `Hyperliquid perpCategories (spot classify) failed: ${(e as Error)?.message ?? e}`,
      )
    }
  }

  /** Asset class for a SPOT pair whose base is `baseTicker` (canonical /
   *  normalized). Returns a TradFi class ONLY for an un-curated HIP-1 spot
   *  token that namesquats a real ticker — a permissionless deployment we
   *  should HIDE from the listing (near-zero depth, one-genesis-address
   *  synthetic; the real equity exposure is the HIP-3 perp, which HL curates
   *  and which we classify on the perp path). Undefined = keep (legit).
   *
   *  Signal (spotMeta-only, no per-token calls): the base ticker matches a
   *  TradFi-classified perp (`perpCategories`) AND the token is NOT a curated
   *  Unit issuance. Unit-bridged assets — crypto ('Unit Bitcoin') and Unit
   *  xStocks ('Unit SP500 xStock') alike — start their `fullName` with
   *  'Unit ' and are kept; the namesquats (fullName null or '… - Wagyu.xyz')
   *  are hidden. This also protects real Unit crypto from a coincidental
   *  ticker collision with a TradFi perp. */
  public spotNamesquatClass(
    baseTicker: string,
    fullName?: string | null,
  ): ExchangeInfo['assetClass'] {
    if ((fullName ?? '').startsWith('Unit ')) return undefined
    return this.assetClassByBase.get(baseTicker)
  }

  @IdMute(mutex, () => 'getCoinByPair')
  public async getPairByCoin(coin: string, market: Market) {
    if (market === 'futures') {
      if (
        this.futuresByCode.size === 0 ||
        this.lastUpdateFutures + this.updateInterval < Date.now()
      ) {
        await this.updateAssets('futures')
      }
      return this.futuresByCode.get(coin) ?? coin
    }
    if (
      this.pairsSpot.size === 0 ||
      this.lastUpdateSpot + this.updateInterval < Date.now()
    ) {
      await this.updateAssets('spot')
    }
    if (coin === 'PURR/USDC') {
      return 'PURR-USDC'
    }
    return this.pairsSpot.get(+coin.replace('@', '')) ?? coin
  }

  /**
   * Wire coin for a futures pair (`BTC-USDC`) or an already-resolved code
   * (`BTC`) — or `null` when Hyperliquid lists neither, e.g. the compact
   * `BTCUSDC` form some callers send. Callers must not forward an unlisted
   * coin: HL answers `500` with a `null` body, which reads as a transient
   * server error and gets retried (see `handleHyperliquidErrors`).
   *
   * While the asset map is unavailable (a failed refresh) we return the input
   * unchanged, so a transient outage degrades to the old pass-through
   * behaviour instead of rejecting every request.
   */
  public async resolveFuturesCoin(pair: string): Promise<string | null> {
    const info = await this.getFuturesInfo(pair)
    if (info) return info.code
    if (this.futuresByCode.size === 0) return pair
    const code = splitDashedPair(pair)?.base ?? pair
    return this.futuresByCode.has(code) ? code : null
  }

  /**
   * Wire coin for a SPOT pair (`PURR-USDC` → `PURR/USDC`, `UBTC-USDC` →
   * `@142`) or an already-wire coin (`@142`, `PURR/USDC`) — or `null` when
   * the spot asset map lists neither, e.g. the compact `PURRUSDC` form.
   * Same contract as `resolveFuturesCoin` (see symbolCodec.ts): unknown
   * symbols must be rejected in one attempt, not forwarded — HL answers
   * `500`/`null` to an unlisted coin, which reads as transient and burns
   * ~93s of retries. While the map is unavailable (failed refresh) the
   * input passes through so an outage degrades instead of hard-failing.
   */
  @IdMute(mutex, () => 'resolveSpotCoin')
  public async resolveSpotCoin(pair: string): Promise<string | null> {
    if (
      this.assetsSpot.size === 0 ||
      this.lastUpdateSpot + this.updateInterval < Date.now()
    ) {
      await this.updateAssets('spot')
    }
    const code = this.assetsSpot.get(pair)
    if (typeof code !== 'undefined') {
      return code === 0 ? 'PURR/USDC' : `@${code}`
    }
    if (this.assetsSpot.size === 0) return pair
    // Already-wire forms pass through unchanged.
    if (pair === 'PURR/USDC' || /^@\d+$/.test(pair)) return pair
    return null
  }

  public async getFuturesInfo(
    pair: string,
  ): Promise<FuturesAssetInfo | undefined> {
    if (
      this.futuresByPair.size === 0 ||
      this.lastUpdateFutures + this.updateInterval < Date.now()
    ) {
      await this.updateAssets('futures')
    }
    return this.futuresByPair.get(pair)
  }

  public async getDeployerFeeScale(pair: string): Promise<number> {
    const info = await this.getFuturesInfo(pair)
    return info?.deployerFeeScale ?? 0
  }

  public async listFuturesAssets(): Promise<FuturesAssetInfo[]> {
    if (
      this.futuresByPair.size === 0 ||
      this.lastUpdateFutures + this.updateInterval < Date.now()
    ) {
      await this.updateAssets('futures')
    }
    return [...this.futuresByPair.values()]
  }

  /** Builder-dex names with at least one listed market (HL native excluded). */
  public async listDexNames(): Promise<string[]> {
    if (
      this.futuresByPair.size === 0 ||
      this.lastUpdateFutures + this.updateInterval < Date.now()
    ) {
      await this.updateAssets('futures')
    }
    return [...this.dexNames]
  }

  /** Same, but a list known to be short is loaded again first. */
  public async listAllDexNames(): Promise<string[]> {
    if (this.unlistedDexes.length) {
      await this.updateAssets('futures', this.failureRetryInterval)
    }
    return this.listDexNames()
  }

  public getUnlistedDexes(): string[] {
    return [...this.unlistedDexes]
  }

  protected async checkLimits(request: string, count?: number): Promise<void> {
    const limit = await limitHelper.addWeight(count)
    if (limit > 0) {
      Logger.warn(
        `Hyperliquid Assets request must sleep for ${limit / 1000}s. Method: ${request}`,
      )
      await sleep(limit)
      await this.checkLimits(request, count)
    }
    return
  }

  /** Backoff before retrying after an empty/failed fetch — keeps a
   *  persistently-failing endpoint from burning rate-limit budget on
   *  every consumer call until the regular interval elapses. */
  private failureRetryInterval = 60 * 1000

  @IdMute(mutex, () => 'updateAssets')
  private async updateAssets(
    market: Market,
    futuresInterval = this.updateInterval,
  ) {
    if (market === 'spot') {
      // Skip if we attempted recently. Use the regular interval when the
      // cache is populated, a much shorter one when it's empty so we can
      // recover from a transient failure without hammering. Crucially we
      // do NOT bypass the guard just because the cache is empty —
      // bypassing causes every caller to re-fetch on every request.
      const sinceLast = Date.now() - this.lastUpdateSpot
      const interval =
        this.pairsSpot.size > 0
          ? this.updateInterval
          : this.failureRetryInterval
      if (this.lastUpdateSpot && sinceLast < interval) {
        return
      }
      try {
        await this.checkLimits('spotMeta', 20)
        const { tokens, universe } = await this.client.spotMeta()
        tokenDisplayMap = buildTokenDisplayMap(tokens)
        universe.forEach((u) => {
          const base = tokens.find((tk) => tk.index === u.tokens[0])
          const quote = tokens.find((tk) => tk.index === u.tokens[1])
          if (base && quote) {
            // Normalized display pair (what we emit everywhere) plus the raw
            // Unit pair registered as a backward-compat alias, so bots created
            // before normalization (stored e.g. 'UETH-USDC') still resolve to
            // the same market. Reverse lookup returns the normalized form.
            const dispPair = `${aliasToken(base.name)}-${aliasToken(quote.name)}`
            const rawPair = `${base.name}-${quote.name}`
            this.assetsSpot.set(dispPair, u.index)
            if (rawPair !== dispPair) this.assetsSpot.set(rawPair, u.index)
            this.pairsSpot.set(u.index, dispPair)
          }
        })
      } catch (e) {
        Logger.error(`Error updating Hyperliquid spot assets: ${e.message}`)
      } finally {
        // Mark "attempted" even on failure so the next request waits the
        // failureRetryInterval rather than re-fetching immediately.
        this.lastUpdateSpot = Date.now()
      }
      return
    }
    // futures: enumerate HL native + builder dexes via perpDexs() + meta({dex})
    // Same logic as spot branch — see comment there. The `size > 0` gate
    // used to live here too and caused every consumer call to re-fetch
    // when the cache was empty (e.g. after a transient network failure),
    // which produced an unbounded retry storm hitting 429.
    {
      const sinceLast = Date.now() - this.lastUpdateFutures
      const interval =
        this.futuresByPair.size > 0
          ? futuresInterval
          : this.failureRetryInterval
      if (this.lastUpdateFutures && sinceLast < interval) {
        return
      }
    }
    try {
      await this.checkLimits('spotMeta', 20)
      const spotTokens = (await this.client.spotMeta()).tokens
      // Keep the display map fresh even when only a futures refresh runs
      // (same spotMeta tokens → identical map as the spot branch).
      tokenDisplayMap = buildTokenDisplayMap(spotTokens)
      // Hyperliquid testnet has thousands of builder dexes (most empty),
      // so enumerating them all on demo wastes the rate-limit budget and
      // never finishes. Skip the perpDexs() fan-out and only fetch HL
      // native meta on demo.
      const isDemo = process.env.HYPERLIQUIDENV === 'demo'
      let perpDexs: RawPerpDex[]
      if (isDemo) {
        perpDexs = [null]
      } else {
        await this.checkLimits('perpDexs', 20)
        perpDexs = (await this.client.perpDexs()) as RawPerpDex[]
      }
      const newByPair = new Map<string, FuturesAssetInfo>()
      const newByCode = new Map<string, string>()
      const newDexNames = new Set<string>()
      const newUnlisted: string[] = []
      for (let i = 0; i < perpDexs.length; i++) {
        const dex = perpDexs[i]
        if (dex && !isSafeIdent(dex.name)) {
          Logger.warn(
            `Hyperliquid skipping dex with unsafe name: ${JSON.stringify(dex.name)}`,
          )
          continue
        }
        // Per-dex try/catch — one bad dex must not poison the whole map.
        // A thrown meta() (or downstream) call previously caused dexNames
        // to stay empty and all multi-dex consumers to iterate only HL
        // native, hanging on retries until the rate limiter 429s.
        try {
          await this.checkLimits('meta', 20)
          const meta = (await (dex
            ? this.client.meta({ dex: dex.name })
            : this.client.meta())) as unknown as RawPerpsMeta
          if (!meta.universe || meta.universe.length === 0) continue
          const collateralIdx = meta.collateralToken ?? 0
          const quoteToken = spotTokens.find((t) => t.index === collateralIdx)
          const quoteAsset = quoteToken?.name
            ? aliasToken(quoteToken.name)
            : 'USDC'
          if (!isSafeIdent(quoteAsset)) {
            Logger.warn(
              `Hyperliquid skipping ${dex?.name ?? 'native'}: unsafe quote ${JSON.stringify(quoteAsset)}`,
            )
            continue
          }
          if (dex) newDexNames.add(dex.name)
          const deployerFeeScale = dex ? +(dex.deployerFeeScale ?? '0') : 0
          meta.universe.forEach((u, coinIdx) => {
            // Builder-dex universes return names already prefixed (e.g.
            // 'xyz:HYUNDAI'). Use slice rather than split(':')[1] so an
            // asset name containing extra colons is preserved intact —
            // and then sanitized below.
            const code = u.name
            const baseRaw =
              dex && u.name.startsWith(`${dex.name}:`)
                ? u.name.slice(dex.name.length + 1)
                : u.name
            const baseName = aliasToken(baseRaw)
            if (!isSafeIdent(baseName)) {
              Logger.warn(
                `Hyperliquid skipping unsafe asset: ${JSON.stringify(u.name)} (dex=${dex?.name ?? 'native'})`,
              )
              return
            }
            const basePair = `${baseName}-${quoteAsset}`
            // Always prefix builder-dex pairs: provider:BASE-QUOTE.
            // HL native stays unprefixed.
            const pair = dex ? `${dex.name}:${basePair}` : basePair
            // HL encodes builder-dex assets as `100000 + slot * 10000 +
            // coinIdx` where `slot` is the position in `perpDexs()` —
            // including the null (HL native) slot at index 0. So xyz at
            // perpDexs[1] uses multiplier 1, not 0. Earlier `(i - 1)` was
            // an off-by-one and produced asset indices one builder-dex
            // slot too low (e.g. 100001 for xyz:TSLA instead of 110001),
            // which HL rejects with "invalid spot".
            const assetIndex = i === 0 ? coinIdx : 100000 + i * 10000 + coinIdx
            if (newByPair.has(pair)) {
              Logger.warn(
                `Hyperliquid duplicate pair ${pair}: keeping ${newByPair.get(pair)!.code}, dropping ${code}`,
              )
              return
            }
            newByPair.set(pair, {
              pair,
              code,
              assetIndex,
              quoteAsset,
              dexName: dex?.name ?? null,
              deployerFeeScale,
              onlyIsolated: !!u.onlyIsolated,
              szDecimals: u.szDecimals,
              maxLeverage: u.maxLeverage,
              isDelisted: !!u.isDelisted,
              marginTableId: u.marginTableId,
            })
            newByCode.set(code, pair)
          })
        } catch (e) {
          Logger.error(
            `Hyperliquid meta failed for ${dex?.name ?? 'native'}: ${(e as Error)?.message ?? e}`,
          )
          if (dex) newUnlisted.push(dex.name)
        }
      }
      // Authoritative asset class for builder-dex (HIP-3) TradFi perps.
      // `perpCategories` maps each wire code (`dex:ASSET`, e.g. `xyz:AAPL`) to
      // Hyperliquid's own category (stocks/commodities/indices/fx/preipo/crypto).
      // One call returns every dex. Not exposed by the SDK, so we go through the
      // transport directly (respects the connector's outbound IP binding). On
      // any failure we leave classes unset → everything defaults to crypto.
      if (!isDemo) {
        try {
          await this.checkLimits('perpDexs', 20)
          const cats = (await this.client.transport.request('info', {
            type: 'perpCategories',
          })) as [string, string][]
          if (Array.isArray(cats)) {
            const catByCode = new Map(cats)
            for (const info of newByPair.values()) {
              const cls = hyperliquidPerpCategoryToClass(
                catByCode.get(info.code),
              )
              if (cls) info.assetClass = cls
            }
          }
        } catch (e) {
          Logger.warn(
            `Hyperliquid perpCategories failed: ${(e as Error)?.message ?? e}`,
          )
        }
      }
      this.futuresByPair = newByPair
      this.futuresByCode = newByCode
      this.dexNames = newDexNames
      this.unlistedDexes = newUnlisted
    } catch (e) {
      Logger.error(`Error updating Hyperliquid futures assets: ${e.message}`)
    } finally {
      // Mark "attempted" even on failure so the next request waits the
      // failureRetryInterval rather than re-fetching immediately.
      this.lastUpdateFutures = Date.now()
    }
  }
}

/** Read a non-negative integer env var, falling back to `def`. */
const hlEnvInt = (name: string, def: number): number => {
  const v = Number(process.env[name])
  return Number.isFinite(v) && v >= 0 ? v : def
}

/**
 * Adaptive Hyperliquid `clearinghouseState` fan-out control.
 *
 * `clearinghouseState` is per-dex: covering HL native + every HIP-3 builder dex
 * means one info call per dex. The builder-dex list has grown to ~10 and keeps
 * growing, so a naive poll fires ~10 calls — and it runs twice per cycle
 * (balance + positions), for every HL user sharing an egress IP. That blew past
 * Hyperliquid's ~1200 weight/min/IP info budget (clearinghouseState = 2 wt) and
 * returned 429, silently dropping that dex's state for the poll.
 *
 * A dex the user has no position / balance / resting order on returns empty
 * state, so skipping it loses nothing. This tracker remembers, per wallet, which
 * dexes the user is actually active on so routine polls hit only HL native +
 * those dexes. New activity is discovered by:
 *   - {@link markActive} when we place an order on a dex (instant; covers all
 *     Gainium-driven trades before the position/balance even settles), and
 *   - a periodic FULL sweep (every `fullSweepMs`) that re-queries every dex and
 *     picks up out-of-band activity (manual HL trades, funding, transfers).
 * A dex is dropped once it has shown no activity for `activeTtlMs`.
 *
 * Env knobs (rate-limit tuning without a redeploy):
 *   HL_DEX_FANOUT_ADAPTIVE=0  -> disable; always full fan-out (old behaviour)
 *   HL_DEX_FULL_SWEEP_MS      -> full-sweep cadence (default 60000)
 *   HL_DEX_ACTIVE_TTL_MS      -> how long a dex stays "active" (default 300000)
 */
class HyperliquidDexActivity {
  private static instance: HyperliquidDexActivity
  static getInstance(): HyperliquidDexActivity {
    if (!HyperliquidDexActivity.instance) {
      HyperliquidDexActivity.instance = new HyperliquidDexActivity()
    }
    return HyperliquidDexActivity.instance
  }

  private readonly adaptive = process.env.HL_DEX_FANOUT_ADAPTIVE !== '0'
  private readonly fullSweepMs = hlEnvInt('HL_DEX_FULL_SWEEP_MS', 60_000)
  private readonly activeTtlMs = hlEnvInt('HL_DEX_ACTIVE_TTL_MS', 5 * 60_000)
  // Open-orders relies on the clearinghouse-driven discovery below and does NOT
  // full-sweep every poll (its frontendOpenOrders call is weight 20 — the
  // heaviest info draw). It keeps its OWN, much slower safety sweep purely to
  // cover the one edge clearinghouse discovery can miss: a reduce-only resting
  // order on a dex whose collateral has since dropped to ~0 (accountValue ~0 =>
  // not "active"), plus bootstrap before the first discovery has run.
  private readonly openSweepMs = hlEnvInt('HL_OPENORDERS_SWEEP_MS', 20 * 60_000)

  constructor() {
    // Emit the EFFECTIVE config once at first use so a deployed env tune is
    // verifiable from the logs (dotenv-loaded vars aren't visible via pm2 env).
    Logger.log(
      `HL dex fan-out config: adaptive=${this.adaptive} fullSweepMs=${this.fullSweepMs} activeTtlMs=${this.activeTtlMs} openSweepMs=${this.openSweepMs}`,
      'HyperliquidDexActivity',
    )
  }

  /**
   * wallet(lowercased) -> {
   *   active:      dex -> lastSeenMs (shared across all 3 methods),
   *   discoveryAt: last clearinghouse discovery sweep (balance+positions share it),
   *   openSweepAt: last open-orders safety sweep,
   * }
   */
  private readonly perUser = new Map<
    string,
    { active: Map<string, number>; discoveryAt: number; openSweepAt: number }
  >()

  private entry(user: string) {
    const key = `${user ?? ''}`.toLowerCase()
    let e = this.perUser.get(key)
    if (!e) {
      e = { active: new Map(), discoveryAt: 0, openSweepAt: 0 }
      this.perUser.set(key, e)
    }
    return e
  }

  private activeDexes(
    e: { active: Map<string, number> },
    allDexes: string[],
    now: number,
  ): string[] {
    const listed = new Set(allDexes)
    const dexes: string[] = []
    for (const [dex, seen] of e.active) {
      if (listed.has(dex) && now - seen < this.activeTtlMs) dexes.push(dex)
    }
    return dexes
  }

  /**
   * Discovery plan for the clearinghouseState methods (balance + positions).
   * They SHARE one `discoveryAt` timer, so only the first of the two past the
   * interval does the all-dex sweep that rebuilds the active set — the other
   * (and every open-orders poll) rides that shared result. HL native is always
   * queried by the caller and is not included here.
   */
  planClearinghouse(
    user: string,
    allDexes: string[],
    full = false,
  ): { dexes: string[]; fullSweep: boolean } {
    if (!this.adaptive) return { dexes: allDexes, fullSweep: true }
    const now = Date.now()
    const e = this.entry(user)
    if (full || now - e.discoveryAt >= this.fullSweepMs) {
      e.discoveryAt = now
      return { dexes: allDexes, fullSweep: true }
    }
    return { dexes: this.activeDexes(e, allDexes, now), fullSweep: false }
  }

  /**
   * Plan for open-orders: normally just the shared active set (no fan-out),
   * with an occasional slow safety sweep (`openSweepMs`) to bootstrap and to
   * catch the reduce-only-on-empty-dex edge. This removes ~3/4 of the weight-20
   * open-orders sweeps versus sweeping every interval.
   */
  planOpenOrders(
    user: string,
    allDexes: string[],
    full = false,
  ): { dexes: string[]; fullSweep: boolean } {
    if (!this.adaptive) return { dexes: allDexes, fullSweep: true }
    const now = Date.now()
    const e = this.entry(user)
    if (full || now - e.openSweepAt >= this.openSweepMs) {
      e.openSweepAt = now
      return { dexes: allDexes, fullSweep: true }
    }
    return { dexes: this.activeDexes(e, allDexes, now), fullSweep: false }
  }

  /** Record a single dex as active right now (e.g. on order placement). */
  markActive(user: string, dex?: string | null): void {
    if (!dex) return
    this.entry(user).active.set(dex, Date.now())
  }

  /**
   * wallet(lowercased) -> dexes whose LAST clearinghouse read failed. A dex is
   * asked for only once per full sweep while it looks empty, so without this a
   * failed read would look like an empty wallet until the next sweep.
   */
  private readonly unread = new Map<string, Set<string>>()

  markRead(user: string, dex: string | undefined, ok: boolean): void {
    if (!dex) return
    const key = `${user ?? ''}`.toLowerCase()
    if (ok) {
      const dexes = this.unread.get(key)
      dexes?.delete(dex)
      if (dexes && !dexes.size) this.unread.delete(key)
      return
    }
    const dexes = this.unread.get(key) ?? new Set<string>()
    dexes.add(dex)
    this.unread.set(key, dexes)
  }

  unreadDexes(user: string): string[] {
    return [...(this.unread.get(`${user ?? ''}`.toLowerCase()) ?? [])]
  }

  /** Was this dex seen in use lately? */
  isActive(user: string, dex: string): boolean {
    return this.activeDexes(this.entry(user), [dex], Date.now()).length > 0
  }

  /**
   * Refresh the active set from a completed pass: `seenActive` are the dexes
   * that showed a position/balance/order this pass. Also prunes dexes that have
   * shown no activity within `activeTtlMs`.
   */
  observe(user: string, seenActive: Iterable<string>): void {
    const now = Date.now()
    const e = this.entry(user)
    for (const dex of seenActive) e.active.set(dex, now)
    for (const [dex, seen] of e.active) {
      if (now - seen >= this.activeTtlMs) e.active.delete(dex)
    }
  }
}

/** Does a clearinghouseState carry any activity worth tracking the dex for? */
const hlStateHasActivity = (state: unknown): boolean => {
  const s = state as {
    assetPositions?: unknown[]
    marginSummary?: { accountValue?: string | number }
    withdrawable?: string | number
  } | null
  if (!s) return false
  if (Array.isArray(s.assetPositions) && s.assetPositions.length > 0)
    return true
  if ((Number(s.marginSummary?.accountValue) || 0) > 0) return true
  if ((Number(s.withdrawable) || 0) > 0) return true
  return false
}

/**
 * Hyperliquid account abstraction modes whose collateral lives in the SPOT
 * clearinghouse. Per HL's docs: "unified account and portfolio margin show all
 * balances and holds in the spot clearinghouse state. Individual perp dex user
 * states are not meaningful." — so `clearinghouseState` reads accountValue=0 /
 * withdrawable=0 for these wallets even when they hold funds, and a perps
 * balance built from it shows an empty account.
 */
export const HL_SPOT_COLLATERAL_MODES = new Set([
  'unifiedAccount',
  'portfolioMargin',
])

/** Per-wallet `userAbstraction` cache. Users can switch mode in the HL UI, so
 *  the entry expires; a failed lookup is not cached. */
const HL_ABSTRACTION_TTL_MS = 5 * 60 * 1000
/**
 * Account modes in which every perp dex keeps its own collateral, so an order
 * can only use the money of the dex it trades on. An allow-list on purpose: in
 * any other mode the venue may move or pool the money itself, and reporting one
 * wallet as empty would then refuse an order the venue accepts.
 */
export const HL_SEPARATE_WALLET_MODES = new Set(['default', 'disabled'])

const hlAbstractionCache = new Map<string, { mode: string; at: number }>()

/**
 * Perps balance for a unified / portfolio-margin wallet, from its spot
 * clearinghouse state: one entry per perps collateral asset. `hold` is the
 * amount HL reserves (cross margin + open orders), so free = total - hold.
 */
export const hlUnifiedPerpBalance = (
  balances: Array<{ coin: string; total: string; hold: string }>,
  collateral: Set<string>,
  alias: (coin: string) => string,
): FreeAsset => {
  const totals = new Map<string, { free: number; locked: number }>()
  for (const b of balances) {
    const asset = alias(b.coin)
    if (!collateral.has(asset)) continue
    const locked = Math.max(0, +b.hold || 0)
    const free = Math.max(0, (+b.total || 0) - locked)
    const cur = totals.get(asset) ?? { free: 0, locked: 0 }
    cur.free += free
    cur.locked += locked
    totals.set(asset, cur)
  }
  const res: FreeAsset = []
  totals.forEach((v, asset) => res.push({ asset, ...v }))
  return res
}

/**
 * Classify an HL info-endpoint error for retry decisions.
 *
 * 422 "Failed to deserialize the JSON body into the target type" is HL
 * refusing to PARSE our request body — deterministic, and identical on every
 * attempt. It was classified `transient` (d1adea7, generalized in 7fdd1ec) on
 * the assumption it was an HL blip; it is not. In practice it means the
 * configured account address is not a well-formed HL address, so retrying
 * only multiplied a guaranteed failure by 3 and — because balance/positions
 * fan out over HL native + every active builder dex — burned enough of the
 * shared per-IP info budget to push OTHER accounts on the same egress node
 * into 429. Treat it as `fatal`: fail the call once, loudly.
 */
const hlInfoErrorKind = (err: unknown): 'rate' | 'fatal' => {
  const e = err as {
    response?: { status?: number }
    status?: number
    message?: string
  }
  const status = e?.response?.status ?? e?.status
  const msg = `${e?.message ?? ''}`.toLowerCase()
  if (
    status === 429 ||
    msg.includes('too many requests') ||
    msg.includes('429')
  )
    return 'rate'
  return 'fatal'
}

/**
 * Does `key` look like an address Hyperliquid's info endpoint will accept as
 * `user`? Probed against api.hyperliquid.xyz (see `bad-address.spec.ts`): HL
 * accepts `0x` + 40 hex OR a bare 40-hex string, and answers 422 "Failed to
 * deserialize the JSON body into the target type" for everything else —
 * wrong length, trailing whitespace, non-hex, uppercase `0X`, empty.
 *
 * Deliberately NOT stricter than HL itself: a bare 40-hex address works today,
 * so rejecting it here would break an account that is currently fine.
 */
const HL_ADDRESS_RE = /^(0x)?[0-9a-fA-F]{40}$/
const hlAddressLooksValid = (key: unknown): boolean =>
  typeof key === 'string' && HL_ADDRESS_RE.test(key)

/** Marker for "this connection can never talk to HL as configured". */
const HL_BAD_ADDRESS_CODE = 4220

/**
 * The SDK's own rejection when the `wallet` it was handed is none of the four
 * shapes it understands (viem account, ethers v5/v6 signer, or a secp256k1
 * private-key string). Lowercased because `handleHyperliquidErrors` lowercases
 * every message before it leaves the connector — this is the exact substring
 * that reaches bot logs and the bot-error rules that match on them, so it must
 * stay verbatim inside whatever text we return.
 *
 * @see https://github.com/nktkas/hyperliquid — `signing/_signTypedData/mod.ts`
 */
const HL_UNSUPPORTED_WALLET = 'unsupported wallet for signing typed data'

/**
 * What the user must go and paste, said once and reused everywhere.
 *
 * Kept short on purpose: main-app truncates a quoted connector reason at 300
 * characters (`core/src/exchange/verifyFailureMessage.ts`), and the actionable
 * half must survive that.
 */
const HL_SIGNING_KEY_HELP =
  `Enter the 64-character private key shown when you created the ` +
  `Hyperliquid API wallet, with no spaces or line breaks — not your wallet ` +
  `address and not your seed phrase.`

/**
 * A Hyperliquid credential is a raw secp256k1 private key, and the SDK accepts
 * it only as `0x` + 64 hex (or bare 64 hex). Everything else — a trailing
 * newline from a password manager, a wrapped paste, an uppercase `0X` prefix —
 * makes it fall through every branch of the SDK's wallet dispatch and throw
 * {@link HL_UNSUPPORTED_WALLET} at *signing* time only.
 *
 * That is the worst possible place to find out: info requests (balance,
 * positions, open orders) never sign, so the connection verifies fine and
 * looks healthy, and the credential fails for the first time when a live bot
 * tries to place, cancel or set leverage (Claus #551).
 *
 * So normalize the shapes that are a valid key wearing extra characters:
 * strip all whitespace and re-prefix a `0x`/`0X`/bare 64-hex body. Anything
 * that is not 64 hex characters underneath is returned trimmed and unchanged —
 * it is not a key, and quietly reshaping it would only move the failure.
 */
const HL_PRIVATE_KEY_RE = /^(?:0[xX])?([0-9a-fA-F]{64})$/
const normalizeHlPrivateKey = (secret: unknown): string => {
  const raw = `${secret ?? ''}`
  const compact = raw.replace(/\s+/g, '')
  const m = HL_PRIVATE_KEY_RE.exec(compact)
  return m ? `0x${m[1]}` : raw.trim()
}

/** Best-effort Retry-After (ms) from an HL 429, capped so we never stall long. */
const hlRetryAfterMs = (err: unknown): number | undefined => {
  const resp = (err as { response?: { headers?: unknown } })?.response
  const headers = resp?.headers as
    { get?: (k: string) => string | null } | Record<string, string> | undefined
  if (!headers) return undefined
  const raw =
    typeof (headers as { get?: unknown }).get === 'function'
      ? (headers as { get: (k: string) => string | null }).get('retry-after')
      : ((headers as Record<string, string>)['retry-after'] ??
        (headers as Record<string, string>)['Retry-After'])
  if (raw == null) return undefined
  const secs = Number(raw)
  if (Number.isFinite(secs)) return Math.min(5000, Math.max(0, secs * 1000))
  const at = Date.parse(String(raw))
  if (!Number.isNaN(at)) return Math.min(5000, Math.max(0, at - Date.now()))
  return undefined
}

/**
 * Optional short-TTL cache + in-flight coalescing for identical
 * `clearinghouseState` fetches (same wallet + dex + network). balance and
 * positions read the same per-dex state each poll; within the TTL the second
 * reuses the first instead of issuing another info call. OFF by default — set
 * HL_CH_STATE_CACHE_MS to a small value (1000-2000) to enable. Trades up to
 * `ttlMs` of staleness (may miss a fill inside the window) for fewer info calls.
 */
class HyperliquidChStateCache {
  private static instance: HyperliquidChStateCache
  static getInstance(): HyperliquidChStateCache {
    if (!HyperliquidChStateCache.instance) {
      HyperliquidChStateCache.instance = new HyperliquidChStateCache()
    }
    return HyperliquidChStateCache.instance
  }

  private readonly ttlMs = hlEnvInt('HL_CH_STATE_CACHE_MS', 0)
  private readonly cache = new Map<string, { at: number; value: unknown }>()
  private readonly inflight = new Map<string, Promise<unknown>>()

  constructor() {
    Logger.log(
      `HL clearinghouseState cache: ${
        this.ttlMs > 0 ? `ON ttlMs=${this.ttlMs}` : 'OFF'
      }`,
      'HyperliquidChStateCache',
    )
  }

  get enabled(): boolean {
    return this.ttlMs > 0
  }

  /** Fresh cached value, or undefined if disabled/absent/expired. */
  peek(key: string): unknown | undefined {
    if (!this.enabled) return undefined
    const hit = this.cache.get(key)
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.value
    if (hit) this.cache.delete(key)
    return undefined
  }
  set(key: string, value: unknown): void {
    if (this.enabled) this.cache.set(key, { at: Date.now(), value })
  }
  inFlight(key: string): Promise<unknown> | undefined {
    return this.enabled ? this.inflight.get(key) : undefined
  }
  track(key: string, p: Promise<unknown>): void {
    if (!this.enabled) return
    this.inflight.set(key, p)
    // `.finally()` returns a promise that RE-RAISES p's rejection; the primary
    // consumer (`await run` / `await flight`) already handles that error, so this
    // derived chain must swallow it. Without the trailing `.catch()` a persistent
    // 429 on clearinghouseState surfaced as an unhandled rejection here and killed
    // the whole connector process (Node ≥15 exits on unhandledRejection).
    void p
      .finally(() => {
        if (this.inflight.get(key) === p) this.inflight.delete(key)
      })
      .catch(() => {})
  }
}

/**
 * Short-TTL cache + in-flight coalescing for `getAllPrices` (Hyperliquid
 * `allMids`).
 *
 * `getAllPrices` fans out ONE `allMids` info call per dex (HL native + every
 * HIP-3 builder dex — currently ~10 and growing), serialized through the shared
 * per-IP rate budget. It is called by `latestPrice` (once per single-symbol
 * price lookup), `getExchangeInfo`, and both `*_getAllExchangeInfo` paths, so
 * many callers overlap in time and each re-runs the full fan-out. Under load
 * that is the dominant driver of Hyperliquid's per-IP `429` throttling of our
 * info calls.
 *
 * Mids are GLOBAL market data (identical for every user on the process), so a
 * single result can be shared:
 *   - `inFlight` coalescing collapses a burst of concurrent callers onto ONE
 *     fan-out instead of N (this is the biggest win — it kills the 429 burst a
 *     herd of `latestPrice` calls would otherwise cause on a cold cache), and
 *   - a `ttlMs` fresh window lets later callers reuse the last result instead of
 *     re-fetching.
 * Only the caller that actually issues the fan-out consumes rate-limit weight;
 * coalesced/cached callers issue no info calls, so the throttle sees fewer
 * requests. Correctness is unchanged: the SAME set of dexes is still covered
 * (unlike per-dex active-dex scoping, which would starve `getAllExchangeInfo`
 * of pairs on idle dexes) — only the call FREQUENCY drops.
 *
 * OFF by default (self-hosted) — set `HL_ALLMIDS_CACHE_MS` to a small value
 * (1000-2000) to enable on prod. `HL_ALLMIDS_STALE_MS` (default 0) optionally
 * extends the window during which a previously-good result is served if a fresh
 * fetch hard-fails (e.g. a 429 burst), hiding the throttle from users at the
 * cost of extra staleness; 0 disables stale-serving.
 *
 * Keyed per (network, market) because spot and futures instances filter the
 * same raw mids differently. Entries are trivially small (one price array).
 *
 * IMPORTANT (bug #93): every derived promise chain here terminates in
 * `.catch(() => {})` so a rejected fetch can never surface as an unhandled
 * rejection and kill the connector process — the same failure mode that took
 * down the connector via `HyperliquidChStateCache`.
 */
class HyperliquidMidsCache {
  private static instance: HyperliquidMidsCache
  static getInstance(): HyperliquidMidsCache {
    if (!HyperliquidMidsCache.instance) {
      HyperliquidMidsCache.instance = new HyperliquidMidsCache()
    }
    return HyperliquidMidsCache.instance
  }

  private readonly ttlMs = hlEnvInt('HL_ALLMIDS_CACHE_MS', 0)
  private readonly staleMs = hlEnvInt('HL_ALLMIDS_STALE_MS', 0)
  private readonly cache = new Map<
    string,
    { at: number; value: AllPricesResponse[] }
  >()
  private readonly inflight = new Map<string, Promise<AllPricesResponse[]>>()

  constructor() {
    Logger.log(
      `HL allMids cache: ${
        this.ttlMs > 0
          ? `ON ttlMs=${this.ttlMs} staleMs=${this.staleMs}`
          : 'OFF'
      }`,
      'HyperliquidMidsCache',
    )
  }

  get enabled(): boolean {
    return this.ttlMs > 0
  }

  /** Fresh cached value (within `ttlMs`), or undefined if disabled/absent/expired. */
  peekFresh(key: string): AllPricesResponse[] | undefined {
    if (!this.enabled) return undefined
    const hit = this.cache.get(key)
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.value
    return undefined
  }

  /**
   * Last value still within `ttlMs + staleMs` — used ONLY as a fallback when a
   * fresh fetch hard-fails. Returns undefined when stale-serving is disabled
   * (`staleMs === 0`) or the value has aged out of the stale window.
   */
  peekStale(key: string): AllPricesResponse[] | undefined {
    if (!this.enabled || this.staleMs <= 0) return undefined
    const hit = this.cache.get(key)
    if (hit && Date.now() - hit.at < this.ttlMs + this.staleMs) return hit.value
    if (hit) this.cache.delete(key)
    return undefined
  }

  set(key: string, value: AllPricesResponse[]): void {
    if (this.enabled) this.cache.set(key, { at: Date.now(), value })
  }

  inFlight(key: string): Promise<AllPricesResponse[]> | undefined {
    return this.enabled ? this.inflight.get(key) : undefined
  }

  /**
   * Register the in-flight fan-out so concurrent callers coalesce onto it, and
   * record its result in the cache on success. Both derived chains end in
   * `.catch(() => {})`; the primary consumer (`await flight`) handles the error.
   */
  track(key: string, p: Promise<AllPricesResponse[]>): void {
    if (!this.enabled) return
    this.inflight.set(key, p)
    void p
      .finally(() => {
        if (this.inflight.get(key) === p) this.inflight.delete(key)
      })
      .catch(() => {})
    void p.then((v) => this.set(key, v)).catch(() => {})
  }
}

/** Hyperliquid keeps this many bars of a width and returns them all at once. */
const CANDLE_HISTORY_BARS = 5000

const HOUR_MS = 60 * 60 * 1000

/**
 * The widths it does not serve, and the one each is merged from (spec 070). It
 * has a `1M` of its own, but that is a fixed 30 days and not a month.
 */
const mergedFrom: Partial<
  Record<
    ExchangeIntervals,
    { base: ExchangeIntervals; step: number; baseStep: number }
  >
> = {
  [ExchangeIntervals.sixH]: {
    base: ExchangeIntervals.twoH,
    step: 6 * HOUR_MS,
    baseStep: 2 * HOUR_MS,
  },
  [ExchangeIntervals.oneMonth]: {
    base: ExchangeIntervals.oneD,
    step: MONTH_STEP_MS,
    baseStep: 24 * HOUR_MS,
  },
}

class HyperliquidExchange extends AbstractExchange implements Exchange {
  static FUTURES_BUILDER_FEE = 0.00045
  static SPOT_BUILDER_FEE = 0.0007
  /**
   * Does a `maxBuilderFee` answer (tenths of a basis point) cover the fee this
   * leg's orders carry? Hyperliquid accepts an order whose builder fee is at
   * or below the approved maximum, so a wallet that approved MORE than ours
   * qualifies. The old check demanded exactly the spot fee, which refused a
   * wallet approved at a higher cap.
   */
  /**
   * Hyperliquid's own words for a revoked or lowered builder-fee approval name
   * neither the builder nor the fix. Keep them first (callers match on them)
   * and say what to do.
   */
  static explainOrderError(error: string) {
    return /builder fee has not been approved/i.test(`${error}`)
      ? `${error} Your wallet no longer approves Gainium's builder fee, so Hyperliquid refuses this order. Approve it again from Exchanges: one signature in your wallet.`
      : error
  }

  static approvalCoversBuilderFee(approved: unknown, futures: boolean) {
    const n = Number(approved)
    const required = Math.round(
      (futures
        ? HyperliquidExchange.FUTURES_BUILDER_FEE
        : HyperliquidExchange.SPOT_BUILDER_FEE) * 100000,
    )
    return Number.isFinite(n) && n >= required
  }
  static MAX_DECIMALS_FUTURES = 6
  static MAX_DECIMALS_SPOT = 8
  static MAX_FIGURES = 5
  /** Hyperliquid info client */
  protected infoClient: hl.InfoClient
  /** Hyperliquid exchange client */
  protected exchangeClient: hl.ExchangeClient
  /** Retry count. Default 10 */
  private retry: number
  /** Array of error codes, after which retry attempt is executed */
  private retryErrors: string[]
  protected futures?: Futures
  private demo = process.env.HYPERLIQUIDENV === 'demo'
  private code?: string
  /** {@link normalizeHlPrivateKey} of `secret` — what actually signs. */
  private signingKey: string
  constructor(
    futures: Futures,
    key: string,
    secret: string,
    passphrase?: string,
    _environment?: string,
    _keysType?: string,
    _okxSource?: string,
    code?: string,
    _subaccount?: boolean,
  ) {
    super({ key, secret, passphrase, subaccount: `${_subaccount}` === 'true' })
    // A key wearing whitespace or an uppercase `0X` is a valid key the SDK
    // cannot see; normalize once here so every signer built from this instance
    // (and the nonce bucket keyed off it) agrees. See normalizeHlPrivateKey.
    this.signingKey = normalizeHlPrivateKey(secret)
    this.infoClient = new hl.InfoClient({
      transport: new hl.HttpTransport({ isTestnet: this.demo }),
    })
    this.exchangeClient = new hl.ExchangeClient({
      transport: new hl.HttpTransport({ isTestnet: this.demo }),
      wallet: this.signingKey as `0x${string}`,
      isTestnet: this.demo,
      // Per-signer monotonic nonce shared across all in-process clients. The SDK
      // default is per-client, but this connector builds a fresh client per
      // request, so concurrent same-signer actions would otherwise collide on
      // the same Date.now() nonce → "duplicate nonce". See ./nonce.ts.
      nonceManager: makeSharedNonce(this.signingKey),
    })
    this.retry = 10
    this.retryErrors = ['429']
    this.futures = futures === Futures.null ? this.futures : futures
    this.code = code
  }

  private methodNotSupported() {
    return this.returnBad(this.getEmptyTimeProfile())(
      new Error('Method not supported'),
    )
  }

  async getRebateOverview(
    _timestamp: number,
  ): Promise<BaseReturn<RebateOverview>> {
    return this.methodNotSupported()
  }

  async getRebateRecords(
    _timestamp: number,
    _startTime?: number,
    _endTime?: number,
  ): Promise<BaseReturn<RebateRecord[]>> {
    return this.methodNotSupported()
  }

  get usdm() {
    return this.futures === Futures.usdm
  }

  get coinm() {
    return false
  }

  get _key() {
    return this.key as `0x${string}`
  }

  /**
   * Fail before we ever call Hyperliquid with an address it cannot parse.
   *
   * `_key` is the user's configured account address, cast to `0x${string}`
   * but never validated. A typo (a dropped character, a stray space) makes
   * EVERY info request answer 422 "Failed to deserialize the JSON body into
   * the target type" — once per dex, per poll, on whichever connector node
   * the balancer routed the account to, which reads as a fleet-wide incident
   * rather than one misconfigured account (bug #313).
   *
   * Worse, the per-dex catches in the balance/positions/open-orders loops
   * swallow that failure into `null`, so the account came back as
   * `status: OK` with an EMPTY balance and NO positions — a configuration
   * error presenting as "you have no funds". Throwing here surfaces it as a
   * real error instead. The message is deliberately free of any substring
   * `handleHyperliquidErrors` retries on, so it fails once and stops.
   */
  private assertConfiguredAddress(): void {
    if (hlAddressLooksValid(this._key)) return
    throw new HyperliquidError(
      `Hyperliquid: invalid wallet address configured (${JSON.stringify(
        `${this._key ?? ''}`.slice(0, 12),
      )}…) — expected a 40-character hex address`,
      HL_BAD_ADDRESS_CODE,
    )
  }

  /** Is this the "address is unusable" error raised by {@link assertConfiguredAddress}? */
  private isBadAddressError(e: unknown): boolean {
    return (e as { code?: number })?.code === HL_BAD_ADDRESS_CODE
  }

  /**
   * Can the stored secret actually sign? Answered with the SDK's own
   * `getWalletAddress`, i.e. the exact dispatch that decides whether an order
   * gets signed or throws {@link HL_UNSUPPORTED_WALLET} — so this cannot drift
   * from runtime behaviour.
   *
   * Verification never used to touch the secret at all: `getAccountRole` and
   * `getBalance` are *info* requests keyed on the public address, so a
   * credential that could never sign anything verified green and then failed
   * on every order, cancel and leverage change a live bot attempted
   * (Claus #551 — five DCA bots on one connection, all three call classes).
   * Failing here instead turns a permanent, silent trading outage into a
   * rejected connection with an instruction.
   */
  async checkSigningKey(): Promise<{ ok: boolean; reason?: string }> {
    if (!`${this.secret ?? ''}`.trim()) {
      return {
        ok: false,
        reason: `Hyperliquid API wallet private key is missing. ${HL_SIGNING_KEY_HELP}`,
      }
    }
    try {
      await getWalletAddress(this.signingKey as `0x${string}`)
      return { ok: true }
    } catch {
      // Deliberately quotes the SDK's own wording so this reads as the same
      // fault as the runtime failure it prevents (and matches the same rule).
      return {
        ok: false,
        reason:
          `This Hyperliquid API wallet private key cannot sign ` +
          `(${HL_UNSUPPORTED_WALLET}). ${HL_SIGNING_KEY_HELP}`,
      }
    }
  }

  /**
   * Hyperliquid account role for this connection's address, per HL's own
   * `userRole`. Used at verify time to catch the common onboarding mistake of
   * pasting an **API/agent wallet** address in place of the main account:
   * every info request (balance/positions/orders) must target the master, so
   * an agent address silently returns empty and the bot never sees its own
   * fills. Returns `{ role: 'unknown' }` on any lookup error so verification
   * falls through to the existing balance check rather than hard-failing.
   */
  async getAccountRole(): Promise<{ role: string; master?: string }> {
    try {
      const r = await this.infoClient.userRole({ user: this._key })
      return {
        role: r.role,
        master: r.role === 'agent' ? r.data.user : undefined,
      }
    } catch (e) {
      Logger.warn(
        `Hyperliquid userRole check failed for ${this._key}: ${
          (e as Error)?.message ?? e
        }`,
      )
      return { role: 'unknown' }
    }
  }

  /**
   * Hyperliquid has no permissioned API key — it holds a raw wallet private
   * key — so "does this credential allow withdrawal?" reduces to "whose key is
   * it?".
   *
   * An **API (agent) wallet** may only trade: HL blocks it from withdrawing or
   * transferring. The **master** key can do everything, withdrawal included.
   * `getAccountRole()` guards the *address* field against agent/master
   * confusion, but the `secret` was never validated at all — nothing stopped a
   * user pasting their master private key, handing Gainium a credential with
   * full withdrawal capability. That is the same exposure as a withdrawal-
   * enabled API key elsewhere, so it is reported the same way.
   *
   * The derivation is the SDK's own `getWalletAddress` — the very function that
   * derives the signer when placing orders — so this cannot drift from what
   * actually signs. Derivation failures answer `unknown`, never `no`.
   */
  override async getKeyPermissions(): Promise<KeyPermissions> {
    let signer: string
    try {
      signer = await getWalletAddress(this.signingKey as `0x${string}`)
    } catch (e) {
      return unknownPermissions(
        `Hyperliquid signer address underivable: ${(e as Error)?.message ?? e}`,
      )
    }
    const account = `${this.key ?? ''}`.toLowerCase()
    if (!account) {
      return unknownPermissions('Hyperliquid account address missing')
    }
    const isMasterKey = signer.toLowerCase() === account
    return {
      // A master key can withdraw; an agent key provably cannot.
      withdraw: isMasterKey ? 'yes' : 'no',
      transfer: isMasterKey ? 'yes' : 'no',
      // HL keys are bearer credentials with no IP binding whatsoever.
      ipRestricted: 'no',
      detail: isMasterKey
        ? 'Secret is the master account private key (full withdrawal capability)'
        : 'Secret is an API (agent) wallet key — trade only',
      checkedAt: +new Date(),
    }
  }

  private errorFutures(timeProfile: TimeProfile) {
    return this.returnBad(timeProfile)(new Error('Futures type missed'))
  }

  async getUid() {
    return this.methodNotSupported()
  }

  async getAffiliate(
    uid: string | number,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<boolean>> {
    try {
      timeProfile =
        (await this.checkLimits('getAffiliate', 20, timeProfile)) || timeProfile
      timeProfile = this.startProfilerTime(timeProfile, 'exchange')
      if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
        const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
        if (diff >= this.timeout) {
          Logger.error(
            `Hyperliquid Queue time is too long ${diff / 1000} getAffiliate ${
              this.usdm ? 'usdm' : 'coinm'
            }`,
          )
          return this.returnBad(timeProfile)(new Error('Response timeout'))
        }
      }
      const get = await this.infoClient.maxBuilderFee({
        user: this._key as `0x${string}`,
        builder: uid.toString() as `0x${string}`,
      })
      timeProfile = this.endProfilerTime(timeProfile, 'exchange')
      return this.returnGood<boolean>(timeProfile)(
        HyperliquidExchange.approvalCoversBuilderFee(get, !!this.futures),
      )
    } catch (e) {
      return this.handleHyperliquidErrors(
        this.getAffiliate,
        uid,
        this.endProfilerTime(timeProfile, 'exchange'),
      )(new HyperliquidError(e?.body?.msg ?? e.message, 0))
    }
  }

  async futures_changeLeverage(
    symbol: string,
    leverage: number,
    _side?: PositionSide,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<number>> {
    try {
      if (!this.futures) {
        return this.errorFutures(timeProfile)
      }
      timeProfile =
        (await this.checkLimits('updateLeverage', 1, timeProfile)) ||
        timeProfile
      timeProfile = this.startProfilerTime(timeProfile, 'exchange')
      if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
        const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
        if (diff >= this.timeout) {
          Logger.error(
            `Hyperliquid Queue time is too long ${diff / 1000} futures_changeLeverage ${
              this.usdm ? 'usdm' : 'coinm'
            }`,
          )
          return this.returnBad(timeProfile)(new Error('Response timeout'))
        }
      }
      return await this.exchangeClient
        .updateLeverage(
          {
            asset: +(await this.getCoinByPair(symbol, true)),
            isCross: false,
            leverage,
          },
          {
            vaultAddress: this.subaccount ? (this.key as `0x${string}`) : null,
          },
        )
        .then(() => {
          timeProfile = this.endProfilerTime(timeProfile, 'exchange')

          return this.returnGood<number>(timeProfile)(leverage)
        })
    } catch (e) {
      return this.handleHyperliquidErrors(
        this.futures_changeLeverage,
        symbol,
        leverage,
        _side,
        this.endProfilerTime(timeProfile, 'exchange'),
      )(new HyperliquidError(e?.body?.msg ?? e.message, 0))
    }
  }

  /**
   * Fetch one `clearinghouseState` (HL native when `dex` is undefined, else the
   * builder dex). Centralizes rate-limit acquisition, the queue-timeout bail,
   * and retry/backoff so both balance and positions behave identically.
   *
   * Retry (was previously only in the balance path, and only for 422/deserialize):
   *   - 429 "too many requests" -> honor Retry-After (capped), else short backoff.
   *     A 429 used to fall straight through to the caller's catch and drop that
   *     dex's state (`null`); it is now recovered instead.
   *   - 422 / "Failed to deserialize" -> short fixed backoff.
   *   - anything else -> rethrow to the caller (logged + state dropped as before).
   * Each retry re-acquires a rate-limit slot so it counts against local budget.
   *
   * When the short-TTL cache is enabled (HL_CH_STATE_CACHE_MS>0) a fresh cached
   * value or an in-flight identical fetch is returned WITHOUT consuming a
   * rate-limit slot; `timedOut` is only ever set on the fetch path.
   */
  private async fetchClearinghouseState(
    dex: string | undefined,
    timeProfile: TimeProfile,
  ): Promise<{ state: unknown; timeProfile: TimeProfile; timedOut?: boolean }> {
    this.assertConfiguredAddress()
    const cache = HyperliquidChStateCache.getInstance()
    const key = `${`${this._key}`.toLowerCase()}|${dex ?? 'native'}|${
      this.demo ? 't' : 'm'
    }`

    const cached = cache.peek(key)
    if (cached !== undefined) return { state: cached, timeProfile }
    const flight = cache.inFlight(key)
    if (flight) return { state: await flight, timeProfile }

    timeProfile =
      (await this.checkLimits('getClearinghouseState', 2, timeProfile)) ||
      timeProfile
    if (
      timeProfile.inQueueStartTime &&
      timeProfile.inQueueEndTime &&
      timeProfile.inQueueEndTime - timeProfile.inQueueStartTime >= this.timeout
    ) {
      return { state: null, timeProfile, timedOut: true }
    }

    const callOnce = () =>
      dex
        ? this.infoClient.clearinghouseState({ user: this._key, dex })
        : this.infoClient.clearinghouseState({ user: this._key })

    const run = (async () => {
      const maxRetries = 2
      for (let attempt = 0; ; attempt++) {
        try {
          return await callOnce()
        } catch (err) {
          const kind = hlInfoErrorKind(err)
          if (kind !== 'rate' || attempt >= maxRetries) {
            throw err
          }
          const waitMs =
            hlRetryAfterMs(err) ?? Math.min(2000, 500 * (attempt + 1))
          const userPrefix =
            typeof this._key === 'string' ? this._key.slice(0, 10) : '<unset>'
          Logger.warn(
            `Hyperliquid clearinghouseState ${kind} ${
              dex ?? 'HL native'
            } (user=${userPrefix}…) attempt ${attempt + 1}/${
              maxRetries + 1
            }; wait ${waitMs}ms`,
          )
          await sleep(waitMs)
          // Re-acquire a rate-limit slot for the retry (another real HTTP call).
          await this.checkLimits('getClearinghouseState', 2)
        }
      }
    })()

    cache.track(key, run)
    const activity = HyperliquidDexActivity.getInstance()
    try {
      const state = await run
      activity.markRead(this._key, dex, true)
      cache.set(key, state)
      return { state, timeProfile }
    } catch (e) {
      activity.markRead(this._key, dex, false)
      throw e
    }
  }

  /**
   * Fetch one frontendOpenOrders page (HL native when `dex` is undefined, else
   * the builder dex) with the same 429/transient retry as
   * {@link fetchClearinghouseState}. `frontendOpenOrders` is weight 20 and draws
   * on the SAME per-IP info budget as clearinghouseState, so its per-dex fan-out
   * was a major 429 contributor; a per-dex error previously just dropped that
   * dex's open orders for the poll. No cache here — open orders is read by a
   * single endpoint, so there is nothing to coalesce.
   */
  private async fetchOpenOrdersForDex(
    dex: string | undefined,
    timeProfile: TimeProfile,
  ): Promise<{
    orders: Awaited<ReturnType<typeof this.infoClient.frontendOpenOrders>>
    timeProfile: TimeProfile
    timedOut?: boolean
  }> {
    this.assertConfiguredAddress()
    timeProfile =
      (await this.checkLimits('getFuturesOpenOrders', 20, timeProfile)) ||
      timeProfile
    if (
      timeProfile.inQueueStartTime &&
      timeProfile.inQueueEndTime &&
      timeProfile.inQueueEndTime - timeProfile.inQueueStartTime >= this.timeout
    ) {
      return { orders: [], timeProfile, timedOut: true }
    }
    const callOnce = () =>
      dex
        ? this.infoClient.frontendOpenOrders({ user: this._key, dex })
        : this.infoClient.frontendOpenOrders({ user: this._key })
    const maxRetries = 2
    for (let attempt = 0; ; attempt++) {
      try {
        const orders = await callOnce()
        return { orders, timeProfile }
      } catch (err) {
        const kind = hlInfoErrorKind(err)
        if (kind !== 'rate' || attempt >= maxRetries) {
          throw err
        }
        const waitMs =
          hlRetryAfterMs(err) ?? Math.min(2000, 500 * (attempt + 1))
        const userPrefix =
          typeof this._key === 'string' ? this._key.slice(0, 10) : '<unset>'
        Logger.warn(
          `Hyperliquid frontendOpenOrders ${kind} ${
            dex ?? 'HL native'
          } (user=${userPrefix}…) attempt ${attempt + 1}/${
            maxRetries + 1
          }; wait ${waitMs}ms`,
        )
        await sleep(waitMs)
        await this.checkLimits('getFuturesOpenOrders', 20)
      }
    }
  }

  /**
   * This wallet's HL account abstraction mode (`unifiedAccount`,
   * `portfolioMargin`, `default`, `dexAbstraction`, …) or `null` when the
   * lookup fails — callers then fall back to the per-dex perps state.
   */
  private async getAccountAbstraction(): Promise<string | null> {
    const cached = hlAbstractionCache.get(this._key)
    if (cached && Date.now() - cached.at < HL_ABSTRACTION_TTL_MS) {
      return cached.mode
    }
    try {
      await this.checkLimits('userAbstraction', 20)
      const mode = await this.infoClient.transport.request('info', {
        type: 'userAbstraction',
        user: this._key,
      })
      if (typeof mode !== 'string') return null
      hlAbstractionCache.set(this._key, { mode, at: Date.now() })
      return mode
    } catch (e) {
      Logger.warn(
        `Hyperliquid userAbstraction failed for ${
          typeof this._key === 'string' ? this._key.slice(0, 10) : '<unset>'
        }…: ${(e as Error)?.message ?? e}`,
      )
      return null
    }
  }

  /**
   * Unified / portfolio-margin wallets keep every balance in the spot
   * clearinghouse, so the spot and perps legs read the same money (see
   * {@link HL_SPOT_COLLATERAL_MODES}). `null` when the lookup failed.
   */
  async getSharedWallet(): Promise<BaseReturn<boolean | null>> {
    const mode = await this.getAccountAbstraction()
    return this.returnGood<boolean | null>(this.getEmptyTimeProfile())(
      mode === null ? null : HL_SPOT_COLLATERAL_MODES.has(mode),
    )
  }

  /** Perps balance for a unified / portfolio-margin wallet (see
   *  {@link HL_SPOT_COLLATERAL_MODES}). */
  private async futures_getUnifiedBalance(
    timeProfile: TimeProfile,
  ): Promise<BaseReturn<FreeAsset>> {
    try {
      const assetsCache = HyperliquidAssets.getInstance()
      await assetsCache.ensureSpotAssets()
      // Collateral = HL native USDC + every builder dex's quote token.
      const collateral = new Set<string>(['USDC'])
      for (const a of await assetsCache.listFuturesAssets()) {
        if (a.quoteAsset) collateral.add(aliasToken(a.quoteAsset))
      }
      timeProfile =
        (await this.checkLimits('getSpotClearinghouseState', 2, timeProfile)) ||
        timeProfile
      timeProfile = this.startProfilerTime(timeProfile, 'exchange')
      const get = await this.infoClient.spotClearinghouseState({
        user: this._key,
      })
      timeProfile = this.endProfilerTime(timeProfile, 'exchange')
      return this.returnGood<FreeAsset>(timeProfile)(
        hlUnifiedPerpBalance(get.balances, collateral, aliasToken),
      )
    } catch (e) {
      return this.handleHyperliquidErrors(
        this.futures_getBalance,
        this.endProfilerTime(timeProfile, 'exchange'),
      )(new HyperliquidError(e?.body?.msg ?? e.message, 0))
    }
  }

  async futures_getBalance(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<FreeAsset>> {
    if (!this.futures) {
      return this.errorFutures(timeProfile)
    }
    const mode = await this.getAccountAbstraction()
    if (mode && HL_SPOT_COLLATERAL_MODES.has(mode)) {
      return this.futures_getUnifiedBalance(timeProfile)
    }
    // A failed mode lookup says nothing new: keep the last answer.
    const knownMode = mode ?? hlAbstractionCache.get(this._key)?.mode
    const separateWallets =
      !!knownMode && HL_SEPARATE_WALLET_MODES.has(knownMode)
    const res: FreeAsset = []
    try {
      // HL native always settles in USDC; each builder dex has its own
      // collateral token (USDH, USDE, USDT, …) — fetch one clearinghouseState
      // per dex and label balances with the dex's quote asset.
      // Calls are serialized through checkLimits() — running them in parallel
      // bypasses the rate limiter and triggers 429 on Hyperliquid.
      const assetsCache = HyperliquidAssets.getInstance()
      const allDexNames = await assetsCache.listDexNames()
      const dexQuoteByName = new Map<string, string>()
      const allAssets = await assetsCache.listFuturesAssets()
      for (const a of allAssets) {
        if (a.dexName) dexQuoteByName.set(a.dexName, a.quoteAsset)
      }

      // Only query HL native + dexes this wallet is active on (see
      // HyperliquidDexActivity). Empty dexes return empty state, so skipping
      // them loses no data while cutting the per-poll info-call fan-out that
      // drove the 429s.
      const activity = HyperliquidDexActivity.getInstance()
      const plan = activity.planClearinghouse(this._key, allDexNames)
      type StateOrNull = Awaited<
        ReturnType<typeof this.infoClient.clearinghouseState>
      > | null
      const states: Array<{ asset: string; dex?: string; state: StateOrNull }> =
        []
      const targets: Array<{ asset: string; dex?: string }> = [
        { asset: 'USDC' },
        ...plan.dexes.map((dex) => ({
          asset: dexQuoteByName.get(dex) ?? 'USDC',
          dex,
        })),
      ]
      const seenActive = new Set<string>()
      timeProfile = this.startProfilerTime(timeProfile, 'exchange')
      for (const t of targets) {
        try {
          const r = await this.fetchClearinghouseState(t.dex, timeProfile)
          timeProfile = r.timeProfile
          if (r.timedOut) {
            Logger.error(
              `Hyperliquid Queue time is too long futures_getBalance ${
                this.usdm ? 'usdm' : 'coinm'
              }`,
            )
            return this.returnBad(timeProfile)(new Error('Response timeout'))
          }
          states.push({ ...t, state: r.state as StateOrNull })
          if (t.dex && hlStateHasActivity(r.state)) seenActive.add(t.dex)
        } catch (e) {
          // A bad address fails identically on every dex — surface it once
          // instead of logging it N times and returning an empty balance.
          if (this.isBadAddressError(e)) throw e
          const err = e as {
            message?: string
            response?: { status?: number; statusText?: string }
            body?: unknown
          }
          const status = err.response?.status
          const userPrefix =
            typeof this._key === 'string' ? this._key.slice(0, 10) : '<unset>'
          Logger.error(
            `Hyperliquid clearinghouseState failed for ${
              t.dex ?? 'HL native'
            } (status=${status ?? '?'}, user=${userPrefix}…): ${
              err.message ?? e
            } body=${typeof err.body === 'string' ? err.body : safeStringify(err.body)}`,
          )
          states.push({ ...t, state: null })
          // Failing is not leaving: keep asking for a dex that was in use.
          if (t.dex && activity.isActive(this._key, t.dex)) {
            seenActive.add(t.dex)
          }
        }
      }
      timeProfile = this.endProfilerTime(timeProfile, 'exchange')
      // The per-wallet list says which wallet is unread. Without the list a
      // missing wallet would be a silently smaller total, so fail the read.
      const incomplete = states.some(
        ({ dex, state }) =>
          !state && (!dex || activity.isActive(this._key, dex)),
      )
      if (
        states.every(({ state }) => !state) ||
        (!separateWallets && incomplete)
      ) {
        return this.returnBad(timeProfile)(
          new Error('Hyperliquid wallet balance could not be read'),
        )
      }
      // Rebuild the active-dex set from what this pass actually saw (prunes
      // dexes the user has fully exited; refreshes the rest).
      if (plan.fullSweep) activity.observe(this._key, seenActive)
      else for (const dex of seenActive) activity.markActive(this._key, dex)

      // Aggregate by collateral asset (multiple USDH dexes sum into one entry).
      const totals = new Map<string, { free: number; locked: number }>()
      const wallets = new Map<string, WalletBalance[]>()
      const addWallet = (asset: string, wallet: WalletBalance) =>
        wallets.set(asset, [...(wallets.get(asset) ?? []), wallet])
      for (const { asset, dex, state } of states) {
        if (!state) {
          if (!dex) addWallet(asset, { wallet: '', free: null, locked: null })
          continue
        }
        // Total balance for a futures collateral MUST equal its equity
        // (`marginSummary.accountValue`), i.e. free + locked = accountValue.
        // `free` = the portion available to withdraw / open new orders =
        // `withdrawable`; `locked` = everything else tied up as margin. Crucially
        // `locked` is NOT `totalMarginUsed` — that counts only OPEN-POSITION
        // margin and omits the collateral HL reserves for OPEN ORDERS, so
        // `withdrawable + totalMarginUsed` under-reports the account by the
        // open-order margin (e.g. a grid bot with deep resting ladders shows far
        // less than its real equity). Derive `locked = accountValue - free`
        // instead — it captures position margin + open-order margin + any other
        // reserved collateral, and equals the old `accountValue - withdrawable`.
        //
        // `free` is bounded by THIS dex-state's own accountValue, not the raw
        // (account-level) `withdrawable`: for a healthy single-collateral account
        // withdrawable <= accountValue so this is `withdrawable` (no change); for
        // the anomalous non-primary state reading accountValue=0 while
        // withdrawable carries the account total it collapses to free=0/locked=0,
        // dropping the phantom balance instead of surfacing it under the wrong
        // asset. Both clamped >= 0, so `locked` can never go negative.
        const accountValue = +state.marginSummary.accountValue || 0
        const free = Math.max(
          0,
          Math.min(+state.withdrawable || 0, accountValue),
        )
        const locked = Math.max(0, accountValue - free)
        const cur = totals.get(asset) ?? { free: 0, locked: 0 }
        cur.free += free
        cur.locked += locked
        totals.set(asset, cur)
        if (!dex || accountValue > 0) {
          addWallet(asset, { wallet: dex ?? '', free, locked })
        }
      }
      if (separateWallets) {
        // Includes a dex that failed in an earlier pass and was not asked for
        // in this one.
        for (const dex of activity.unreadDexes(this._key)) {
          if (!allDexNames.includes(dex)) continue
          const asset = dexQuoteByName.get(dex) ?? 'USDC'
          addWallet(asset, { wallet: dex, free: null, locked: null })
          if (!totals.has(asset)) totals.set(asset, { free: 0, locked: 0 })
        }
        // The main wallet alone can be the one that is unread.
        if (!totals.has('USDC')) totals.set('USDC', { free: 0, locked: 0 })
      }
      totals.forEach((v, asset) => {
        res.push({
          asset,
          free: v.free,
          locked: v.locked,
          ...(separateWallets ? { wallets: wallets.get(asset) ?? [] } : {}),
        })
      })
    } catch (e) {
      return this.handleHyperliquidErrors(
        this.futures_getBalance,
        this.endProfilerTime(timeProfile, 'exchange'),
      )(new HyperliquidError(e?.body?.msg ?? e.message, 0))
    }

    return this.returnGood<FreeAsset>(timeProfile)(res)
  }

  protected async getCoinByPair(pair: string, _force = false) {
    return await HyperliquidAssets.getInstance().getCoinByPair(
      pair,
      this.futures ? 'futures' : 'spot',
    )
  }

  /**
   * Strictly resolve OUR symbol to the Hyperliquid wire coin for this
   * instance's market, or `null` for a symbol the asset map doesn't list.
   * Callers must reject a `null` in one attempt (`Unknown Hyperliquid pair`)
   * instead of forwarding — see symbolCodec.ts for the contract and bug #153
   * for what forwarding costs.
   */
  private async resolveCoin(pair: string): Promise<string | null> {
    const assets = HyperliquidAssets.getInstance()
    return this.futures
      ? await assets.resolveFuturesCoin(pair)
      : await assets.resolveSpotCoin(pair)
  }

  private async getPairByCoin(coin: string) {
    return await HyperliquidAssets.getInstance().getPairByCoin(
      coin,
      this.futures ? 'futures' : 'spot',
    )
  }

  /**
   * Returns the HIP-3 deployer fee scale for a futures pair, or 0 for HL
   * native / spot. Used by parent class to gross up base fees.
   */
  public async getDeployerFeeScale(pair: string): Promise<number> {
    if (!this.futures) return 0
    return HyperliquidAssets.getInstance().getDeployerFeeScale(pair)
  }

  async openOrder(
    order: {
      symbol: string
      side: OrderTypes
      quantity: number
      price: number
      newClientOrderId?: string
      type?: 'LIMIT' | 'MARKET'
      reduceOnly?: boolean
      positionSide?: PositionSide
      marginType?: MarginType
    },
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<CommonOrder>> {
    if (order.newClientOrderId) {
      const getOrder = await this.getOrder(
        { symbol: order.symbol, newClientOrderId: order.newClientOrderId },
        timeProfile,
      )
      if (
        getOrder.status === StatusEnum.notok &&
        getOrder.reason !== 'unknownOid'
      ) {
        return getOrder
      }
      if (getOrder.data?.clientOrderId) {
        Logger.warn(
          `Order with ClientOrderId ${order.newClientOrderId} already exists on Hyperliquid`,
        )
        return this.returnBad(timeProfile)(
          new Error(`Client order ID already exists`),
        )
      }
    }
    timeProfile =
      (await this.checkLimits('placeOrder', 1, timeProfile)) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
      const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
      if (diff >= this.timeout) {
        Logger.error(
          `Hyperliquid Queue time is too long ${diff / 1000} openOrder ${
            this.usdm ? 'usdm' : 'coinm'
          }`,
        )
        return this.returnBad(timeProfile)(new Error('Response timeout'))
      }
    }
    const pricePrecision = `${order.price}`.includes('.')
      ? `${order.price}`.split('.')[1].length
      : 0
    const orders: hl.OrderParams = {
      a: +(await this.getCoinByPair(order.symbol, true)),
      b: order.side === 'BUY',
      s: `${order.quantity}`,
      p: this.updateMaxFiguresInPrice(
        `${order.type === 'MARKET' ? (order.side === 'BUY' ? (order.price * 1.1).toFixed(pricePrecision) : (order.price * 0.9).toFixed(pricePrecision)) : order.price}`,
        order.newClientOrderId,
        order.symbol,
      ),
      t: {
        limit: { tif: 'Gtc' },
      },
      r: !!order.reduceOnly,
      c: order.newClientOrderId as `0x${string}`,
    }
    if (!this.futures) {
      orders.r = false
    }
    let builder: hl.OrderParameters['builder'] = undefined
    if (this.code) {
      builder = {
        b: this.code as `0x${string}`,
        f: this.futures
          ? HyperliquidExchange.FUTURES_BUILDER_FEE * 100000
          : HyperliquidExchange.SPOT_BUILDER_FEE * 100000,
      }
    }
    const input: hl.OrderParameters = {
      orders: [orders],
      grouping: 'na',
      builder,
    }
    if (this.code) {
      Logger.log(
        `Placing order with builder ${this.code} and fee ${
          this.futures
            ? HyperliquidExchange.FUTURES_BUILDER_FEE
            : HyperliquidExchange.SPOT_BUILDER_FEE
        } on ${this.futures ? 'futures' : 'spot'} market ${input.builder.b} | ${input.builder.f}`,
        'HyperliquidExchange',
      )
    }
    return this.exchangeClient
      .order(input, {
        vaultAddress: this.subaccount ? (this.key as `0x${string}`) : null,
      })
      .then(async (r: any) => {
        const result: PlaceOrderResponse = r
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if ('error' in result.response.data.statuses[0]) {
          return this.handleHyperliquidErrors(
            this.openOrder,
            order,
            this.endProfilerTime(timeProfile, 'exchange'),
          )(
            new HyperliquidError(
              HyperliquidExchange.explainOrderError(
                result.response.data.statuses[0].error,
              ),
              0,
            ),
          )
        }
        // Discovery hint: mark this order's builder dex active so the next
        // balance/positions poll queries it immediately instead of waiting for
        // the periodic full sweep. Best-effort — never block the order flow.
        if (this.futures) {
          try {
            const info = await HyperliquidAssets.getInstance().getFuturesInfo(
              order.symbol,
            )
            if (info?.dexName) {
              HyperliquidDexActivity.getInstance().markActive(
                this._key,
                info.dexName,
              )
            }
          } catch {
            /* ignore — discovery hint only */
          }
        }
        const getOrderPayload = {
          symbol: order.symbol,
          newClientOrderId: order.newClientOrderId,
        }
        if (order.type === 'MARKET') {
          await sleep(500)
        }
        // A MARKET is sent as a GTC limit padded through the book (above), so
        // when it does not fill at once it rests at the PADDED price, not the
        // requested one: pass no price and let the read-back report the
        // limitPx Hyperliquid actually holds. Hyperliquid also reports every
        // order we send as `Limit`; the order type is the one we placed
        // (spec 042).
        const price =
          'filled' in result.response.data.statuses[0]
            ? result.response.data.statuses[0].filled.avgPx
            : order.type === 'MARKET'
              ? ''
              : `${order.price}`
        const asPlaced = (r: BaseReturn<CommonOrder>) => {
          if (order.type === 'MARKET' && r.status === StatusEnum.ok && r.data) {
            r.data.type = 'MARKET'
          }
          return r
        }
        try {
          return asPlaced(
            await this.getOrder(getOrderPayload, timeProfile, price, true),
          )
        } catch (e) {
          return asPlaced(
            await this.handleHyperliquidErrors(
              this.getOrder,
              getOrderPayload,
              this.endProfilerTime(timeProfile, 'exchange'),
              price,
              true,
            )(e),
          )
        }
      })
      .catch(
        this.handleHyperliquidErrors(
          this.openOrder,
          order,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async getOrder(
    data: { symbol: string; newClientOrderId: string },
    timeProfile = this.getEmptyTimeProfile(),
    price = '',
    useRetry = false,
    retryCount = 0,
  ): Promise<BaseReturn<CommonOrder>> {
    timeProfile =
      (await this.checkLimits('getOrderStatus', 2, timeProfile)) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
      const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
      if (diff >= this.timeout) {
        Logger.error(
          `Hyperliquid Queue time is too long ${diff / 1000} getOrder ${
            this.usdm ? 'usdm' : 'coinm'
          }`,
        )
        return this.returnBad(timeProfile)(new Error('Response timeout'))
      }
    }
    let fee: OrderFeeFields | undefined
    // Set only when the fill history proves a cancel executed less than
    // `origSz - sz` (spec 041).
    let executedFromFills: number | undefined
    return this.infoClient
      .orderStatus({
        user: this._key,
        // A venue oid must go as a JSON number — Hyperliquid 422s a numeric
        // string. Cloids (0x-hex) pass through unchanged.
        oid: /^\d+$/.test(`${data.newClientOrderId}`)
          ? Number(data.newClientOrderId)
          : (data.newClientOrderId as `0x${string}`),
      })
      .then(async (r: any) => {
        const result: OrderResponse = r
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')

        if (result.status === 'unknownOid') {
          if (useRetry && retryCount < 4) {
            await sleep(retryCount >= 1 ? 3000 : 500)
            Logger.warn(
              `Retrying getOrder for ${data.symbol} with OID ${data.newClientOrderId}, attempt ${retryCount + 1}`,
            )
            return this.getOrder(
              data,
              timeProfile,
              price,
              useRetry,
              retryCount + 1,
            )
          }
          return this.returnBad(timeProfile)(
            new HyperliquidError(result.status, 0),
          )
        }
        // A canceled order can carry partial fills (a resting TP that took
        // some size before being canceled). Its booked price must come from
        // the actual fills exactly like the fully-filled case — the resting
        // order struct only knows limitPx and the REMAINING sz.
        const executedSz = +result.order.order.origSz - +result.order.order.sz
        if (
          result.order.order.orderType === 'Limit' &&
          (result.order.status === 'filled' ||
            (result.order.status !== 'open' &&
              isFinite(executedSz) &&
              executedSz > 0))
        ) {
          try {
            const { fills, filledSz, complete, exhausted } =
              await collectOrderFills({
                oid: result.order.order.oid,
                startTime: result.order.order.timestamp,
                executedSz,
                fetchPage: async (startTime) => {
                  timeProfile =
                    (await this.checkLimits(
                      'userFillsByTime',
                      20,
                      timeProfile,
                    )) || timeProfile
                  timeProfile = this.startProfilerTime(timeProfile, 'exchange')
                  return this.infoClient.userFillsByTime({
                    startTime,
                    endTime: result.order.statusTimestamp,
                    user: this._key,
                  })
                },
              })
            // Hyperliquid can lower `sz` on a resting order without a trade
            // (a reduce-only order shrunk to the position), so on a cancel
            // `origSz - sz` is not evidence of a fill. When the whole window
            // was read and the order's fills add up to less, the fills are
            // what executed — none at all is 0 (spec 041). A history that was
            // not read to the end keeps `origSz - sz`, and so does one whose
            // retained history does not reach back to the order's placement
            // (HL keeps only an account's most recent fills, §4.6).
            let shrunkWithoutFill =
              result.order.status !== 'filled' &&
              exhausted &&
              !complete &&
              filledSz < executedSz
            if (shrunkWithoutFill) {
              let covered = false
              try {
                timeProfile =
                  (await this.checkLimits(
                    'userFillsByTime',
                    20,
                    timeProfile,
                  )) || timeProfile
                covered = fillHistoryCovers(
                  await this.infoClient.userFillsByTime({
                    startTime: 0,
                    user: this._key,
                  }),
                  result.order.order.timestamp,
                )
              } catch (e) {
                Logger.warn(
                  `Order ${data.newClientOrderId}: could not read the oldest retained fills: ${e?.message ?? e}`,
                )
              }
              if (!covered) {
                shrunkWithoutFill = false
                Logger.warn(
                  `Order ${data.newClientOrderId} (${result.order.status}) shows origSz - sz ${executedSz} but its fill history holds ${filledSz} and is not proven to reach back to placement at ${result.order.order.timestamp}: keeping origSz - sz`,
                )
              }
            }
            if (shrunkWithoutFill) {
              executedFromFills = filledSz
              Logger.warn(
                `Order ${data.newClientOrderId} (${result.order.status}) shows origSz - sz ${executedSz} but its fill history holds ${filledSz}: reporting ${filledSz} executed`,
              )
            } else if (fills.length && !complete) {
              Logger.warn(
                `Fills for order ${data.newClientOrderId} cover ${filledSz} of executed ${executedSz}: price is from those fills only, fee left to the caller's estimate`,
              )
            }
            if (fills.length) {
              const base = fills.reduce((acc, fill) => acc + +fill.sz, 0)
              const quote = fills.reduce(
                (acc, fill) => acc + +fill.sz * +fill.px,
                0,
              )
              price = (quote / base).toFixed(10)
              Logger.log(
                `Calculated price for order ${data.newClientOrderId} based on fills: ${price}`,
              )
              result.order.order.limitPx = price
              // Same fills, second observation we were discarding: each one
              // carries the fee Hyperliquid actually took (`fee`, negative for
              // a maker rebate) and the token it took it in (`feeToken`, USDC
              // for perps but not universally). This costs no extra request —
              // the fills were already fetched above for the price.
              // `feeToken` is HL's raw token name (UAVAX); alias it to the
              // ticker the pair is listed under (AVAX), or consumers can't
              // tell a base-asset fee from a third-asset one.
              // Only when the fills account for the whole executed size: a fee
              // summed over part of them would be reported as the order's fee
              // and under-state it, where an omitted fee keeps the estimate.
              if (complete || shrunkWithoutFill) {
                fee = normalizeOrderFees(
                  fills.map((f) => ({
                    amount: f.fee,
                    asset: aliasToken(f.feeToken),
                  })),
                  'charge-positive',
                )
              }
            }
            timeProfile = this.endProfilerTime(timeProfile, 'exchange')
          } catch (e) {
            timeProfile = this.endProfilerTime(timeProfile, 'exchange')
            Logger.error(
              `Error fetching fills for order ${data.newClientOrderId}: ${e.message}`,
            )
          }
        }
        return this.returnGood<CommonOrder>(timeProfile)(
          await this.convertOrder(
            result.order.order,
            result.order.status,
            result.order.statusTimestamp,
            price,
            fee,
            executedFromFills,
          ),
        )
      })
      .catch(
        this.handleHyperliquidErrors(
          this.getOrder,
          data,
          this.endProfilerTime(timeProfile, 'exchange'),
          price,
          useRetry,
          retryCount + 1,
        ),
      )
  }

  async cancelOrder(
    order: {
      symbol: string
      newClientOrderId: string
    },
    timeProfile = this.getEmptyTimeProfile(),
  ) {
    timeProfile =
      (await this.checkLimits('futuresCancelOrder', 1, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
      const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
      if (diff >= this.timeout) {
        Logger.error(
          `Hyperliquid Queue time is too long ${diff / 1000} cancelOrder ${
            this.usdm ? 'usdm' : 'coinm'
          }`,
        )
        return this.returnBad(timeProfile)(new Error('Response timeout'))
      }
    }
    const cancel = {
      asset: +(await this.getCoinByPair(order.symbol, true)),
      cloid: order.newClientOrderId as `0x${string}`,
    }
    return this.exchangeClient
      .cancelByCloid(
        {
          cancels: [cancel],
        },
        { vaultAddress: this.subaccount ? (this.key as `0x${string}`) : null },
      )
      .then(async (r: any) => {
        const result: CancelOrderResponse = r
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (result.response.data.statuses[0] === 'success') {
          return await this.getOrder(order, timeProfile, '', true)
        }
        return this.handleHyperliquidErrors(
          this.cancelOrder,
          order,
          this.endProfilerTime(timeProfile, 'exchange'),
        )(new HyperliquidError(result.response.data.statuses[0].error, 1))
      })
      .catch(
        this.handleHyperliquidErrors(
          this.cancelOrder,
          order,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async latestPrice(symbol: string) {
    const res = await this.getAllPrices()
    if (res.status === StatusEnum.notok) {
      return res
    }
    return this.returnGood<number>(res.timeProfile)(
      res.data.find((p) => p.pair === symbol)?.price ?? 0,
    )
  }

  /** Best bid / best ask for a pair: the top level of each side of l2Book */
  async bookTicker(
    symbol: string,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<BookTicker>> {
    timeProfile =
      (await this.checkLimits('l2Book', 2, timeProfile)) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
      const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
      if (diff >= this.timeout) {
        Logger.error(
          `Hyperliquid Queue time is too long ${diff / 1000} bookTicker ${
            this.usdm ? 'usdm' : 'coinm'
          }`,
        )
        return this.returnBad(timeProfile)(new Error('Response timeout'))
      }
    }
    // An unlisted coin is answered 500/null by HL and would be retried as
    // transient — reject it in one attempt (see getCandles).
    const coin = await this.resolveCoin(symbol)
    if (coin === null) {
      return this.returnBad(timeProfile)(
        new Error(`Unknown Hyperliquid pair ${symbol}`),
      )
    }
    return this.infoClient
      .l2Book({ coin })
      .then((book) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        const top = toBookTicker(
          book?.levels?.[0]?.[0]?.px,
          book?.levels?.[1]?.[0]?.px,
        )
        if (!top) {
          return this.returnBad(timeProfile)(noBookTicker(symbol))
        }
        return this.returnGood<BookTicker>(timeProfile)(top)
      })
      .catch(
        this.handleHyperliquidErrors(
          this.bookTicker,
          symbol,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async getExchangeInfo(symbol: string) {
    const res = await this.getAllExchangeInfo()
    if (res.status === StatusEnum.notok) {
      return res
    }
    return this.returnGood<ExchangeInfo>(res.timeProfile)(
      res.data.find((p) => p.pair === symbol),
    )
  }

  async getAllOpenOrders(symbol?: string): Promise<BaseReturn<number>>
  async getAllOpenOrders(
    symbol?: string,
    returnOrders?: boolean,
  ): Promise<BaseReturn<CommonOrder[]>>
  async getAllOpenOrders(
    symbol?: string,
    returnOrders?: boolean,
    full?: boolean,
    timeProfile?: TimeProfile,
  ): Promise<BaseReturn<number> | BaseReturn<CommonOrder[]>>
  async getAllOpenOrders(
    symbol?: string,
    returnOrders = false,
    full = false,
    timeProfile = this.getEmptyTimeProfile(),
  ) {
    let res: CommonOrder[] = []
    let incomplete = false
    let skippedDexes: string[] = []
    try {
      // Default frontendOpenOrders only returns HL native + spot. Builder
      // dexes need a per-dex call. Only query HL native + dexes this wallet is
      // active on (shared HyperliquidDexActivity set — an open order is itself
      // an activity signal that cross-feeds balance/positions discovery).
      const activity = HyperliquidDexActivity.getInstance()
      let targets: Array<string | undefined> = [undefined]
      let fullSweep = false
      if (this.futures) {
        const assets = HyperliquidAssets.getInstance()
        // One symbol lives on one dex: ask that one, active or not.
        const info = symbol ? await assets.getFuturesInfo(symbol) : undefined
        if (info) {
          targets = [info.dexName ?? undefined]
        } else {
          const dexNames = full
            ? await assets.listAllDexNames()
            : await assets.listDexNames()
          const plan = activity.planOpenOrders(this._key, dexNames, full)
          targets.push(...plan.dexes)
          fullSweep = plan.fullSweep
          skippedDexes = this.skippedDexes(dexNames, targets)
          incomplete = full && skippedDexes.length > 0
        }
      }
      type OrdersResult = Awaited<
        ReturnType<typeof this.infoClient.frontendOpenOrders>
      >
      const results: OrdersResult = []
      const seenActive = new Set<string>()
      timeProfile = this.startProfilerTime(timeProfile, 'exchange')
      for (const dex of targets) {
        try {
          const r = await this.fetchOpenOrdersForDex(dex, timeProfile)
          timeProfile = r.timeProfile
          if (r.timedOut) {
            Logger.error(
              `Hyperliquid Queue time is too long getAllOpenOrders ${
                this.usdm ? 'usdm' : 'coinm'
              }`,
            )
            return this.returnBad(timeProfile)(new Error('Response timeout'))
          }
          results.push(...r.orders)
          if (dex && r.orders.length > 0) seenActive.add(dex)
        } catch (e) {
          if (this.isBadAddressError(e)) throw e
          Logger.error(
            `Hyperliquid frontendOpenOrders failed for ${dex ?? 'HL native'}: ${(e as Error)?.message ?? e}`,
          )
          incomplete = true
        }
      }
      timeProfile = this.endProfilerTime(timeProfile, 'exchange')
      if (this.futures) {
        if (fullSweep) activity.observe(this._key, seenActive)
        else for (const dex of seenActive) activity.markActive(this._key, dex)
      }

      const data = (results as OrdersResult).filter((r) =>
        this.futures
          ? !r.coin.includes('/') && !r.coin.startsWith('@')
          : r.coin.startsWith('@') || r.coin.includes('/'),
      )
      await Promise.all(
        (data ?? []).map(async (o) =>
          res.push(await this.convertOrder(o, 'open')),
        ),
      )
    } catch (e) {
      return this.handleHyperliquidErrors(
        this.getAllOpenOrders,
        symbol,
        returnOrders,
        full,
        this.endProfilerTime(timeProfile, 'exchange'),
      )(new HyperliquidError(e?.body?.msg ?? e.message, 0))
    }

    res = res.filter((s) => (symbol ? s.symbol === symbol : true))

    return {
      timeProfile,
      usage: limitHelper.getUsage(),
      status: StatusEnum.ok as StatusEnum.ok,
      data: returnOrders ? res : res.length,
      ...(incomplete ? { incomplete } : {}),
      ...(skippedDexes.length ? { skippedDexes } : {}),
    }
  }

  async getAllOpenOrdersFull(symbol?: string, returnOrders?: boolean) {
    return this.getAllOpenOrders(symbol, returnOrders, true)
  }

  /** Builder dexes an account read says nothing about. */
  private skippedDexes(
    dexNames: string[],
    targets: Array<string | undefined>,
  ): string[] {
    return [
      ...dexNames.filter((dex) => !targets.includes(dex)),
      ...HyperliquidAssets.getInstance().getUnlistedDexes(),
    ]
  }

  async getUserFees(symbol: string) {
    const res = await this.getAllUserFees()
    if (res.status === StatusEnum.notok) {
      return res
    }
    return this.returnGood<UserFee>(res.timeProfile)(
      res.data.find((p) => p.pair === symbol) ?? {
        maker: 0,
        taker: 0,
        pair: symbol,
      },
    )
  }

  async getAllUserFees(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<(UserFee & { pair: string })[]>> {
    const allPairs = await this.getAllExchangeInfo()
    if (allPairs.status === StatusEnum.notok) {
      return allPairs
    }
    timeProfile =
      (await this.checkLimits('placeOrder', 1, timeProfile)) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
      const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
      if (diff >= this.timeout) {
        Logger.error(
          `Hyperliquid Queue time is too long ${diff / 1000} getAllUserFees ${
            this.usdm ? 'usdm' : 'coinm'
          }`,
        )
        return this.returnBad(timeProfile)(new Error('Response timeout'))
      }
    }
    return this.infoClient
      .userFees({ user: this._key })
      .then(async (result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        const baseAdd = +(this.futures
          ? result.userAddRate
          : result.userSpotAddRate)
        const baseCross = +(this.futures
          ? result.userCrossRate
          : result.userSpotCrossRate)
        const builderAdjust = this.code
          ? this.futures
            ? HyperliquidExchange.FUTURES_BUILDER_FEE
            : HyperliquidExchange.SPOT_BUILDER_FEE
          : 0
        const fees = await Promise.all(
          allPairs.data.map(async (p) => {
            const scale = await this.getDeployerFeeScale(p.pair)
            const factor = 1 + scale
            return {
              pair: p.pair,
              maker: baseAdd * factor + builderAdjust,
              taker: baseCross * factor + builderAdjust,
            }
          }),
        )
        return this.returnGood<(UserFee & { pair: string })[]>(timeProfile)(
          fees,
        )
      })
      .catch(
        this.handleHyperliquidErrors(
          this.getAllUserFees,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async futures_getPositionsFull(symbol?: string) {
    return this.futures_getPositions(symbol, true)
  }

  async futures_getPositions(
    symbol?: string,
    full = false,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<PositionInfo[]>> {
    if (!this.futures) {
      return this.errorFutures(timeProfile)
    }
    const res: PositionInfo[] = []
    let incomplete = false
    let skippedDexes: string[] = []
    try {
      // clearinghouseState only returns positions for one dex at a time;
      // enumerate HL native + every builder dex. Calls are serialized
      // through checkLimits — running them in parallel triggers 429.
      // Only query HL native + dexes this wallet is active on (see
      // HyperliquidDexActivity) instead of fanning out to every builder dex.
      const activity = HyperliquidDexActivity.getInstance()
      const assets = HyperliquidAssets.getInstance()
      const allDexNames = full
        ? await assets.listAllDexNames()
        : await assets.listDexNames()
      const plan = activity.planClearinghouse(this._key, allDexNames, full)
      const targets: Array<string | undefined> = [undefined, ...plan.dexes]
      const symbolDex = symbol
        ? (await assets.getFuturesInfo(symbol))?.dexName
        : null
      if (symbolDex && !targets.includes(symbolDex)) targets.push(symbolDex)
      skippedDexes = this.skippedDexes(allDexNames, targets)
      incomplete = full && skippedDexes.length > 0
      type StateOrNull = Awaited<
        ReturnType<typeof this.infoClient.clearinghouseState>
      > | null
      const states: StateOrNull[] = []
      const seenActive = new Set<string>()
      timeProfile = this.startProfilerTime(timeProfile, 'exchange')
      for (const dex of targets) {
        try {
          const r = await this.fetchClearinghouseState(dex, timeProfile)
          timeProfile = r.timeProfile
          if (r.timedOut) {
            Logger.error(
              `Hyperliquid Queue time is too long futures_getPositions ${
                this.usdm ? 'usdm' : 'coinm'
              }`,
            )
            return this.returnBad(timeProfile)(new Error('Response timeout'))
          }
          states.push(r.state as StateOrNull)
          if (dex && hlStateHasActivity(r.state)) seenActive.add(dex)
        } catch (e) {
          if (this.isBadAddressError(e)) throw e
          Logger.error(
            `Hyperliquid clearinghouseState failed for ${dex ?? 'HL native'}: ${(e as Error)?.message ?? e}`,
          )
          states.push(null)
          incomplete = true
        }
      }
      timeProfile = this.endProfilerTime(timeProfile, 'exchange')
      if (plan.fullSweep) activity.observe(this._key, seenActive)
      else for (const dex of seenActive) activity.markActive(this._key, dex)

      const data = states.flatMap((s) => s?.assetPositions ?? [])
      await Promise.all(
        data.map(async (o) => res.push(await this.convertPosition(o))),
      )
    } catch (e) {
      return this.handleHyperliquidErrors(
        this.futures_getPositions,
        symbol,
        full,
        this.endProfilerTime(timeProfile, 'exchange'),
      )(new HyperliquidError(e?.body?.msg ?? e.message, 0))
    }

    const answer = this.returnGood<PositionInfo[]>(timeProfile)(res)
    // One dex did not answer: what is listed is right, what is missing is not
    // known to be closed.
    return {
      ...answer,
      ...(incomplete ? { incomplete } : {}),
      ...(skippedDexes.length ? { skippedDexes } : {}),
    }
  }

  async getCandles(
    symbol: string,
    interval: ExchangeIntervals,
    from?: number,
    to?: number,
    countData?: number,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<CandleResponse[]>> {
    const merged = mergedFrom[interval]
    if (merged) {
      const { base, step, baseStep } = merged
      return readMergedCandles({
        from,
        to,
        maxBars: from ? undefined : countData || 200,
        step,
        baseStep,
        pageSize: CANDLE_HISTORY_BARS,
        heldFrom: Date.now() - (CANDLE_HISTORY_BARS - 1) * baseStep,
        timeProfile,
        read: (start, end, profile) =>
          this.getCandles(symbol, base, start, end, undefined, profile),
        done: (candles, profile) =>
          this.returnGood<CandleResponse[]>(profile)(candles),
      })
    }
    timeProfile =
      (await this.checkLimits('candleSnapshot', 20, timeProfile)) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
      const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
      if (diff >= this.timeout) {
        Logger.error(
          `Hyperliquid Queue time is too long ${diff / 1000} getCandles ${
            this.usdm ? 'usdm' : 'coinm'
          }`,
        )
        return this.returnBad(timeProfile)(new Error('Response timeout'))
      }
    }
    // Resolve the wire coin BEFORE the request. A symbol the asset map lists
    // neither as a pair nor as a code — e.g. the compact 'BTCUSDC' instead of
    // the 'BTC-USDC' pair form — would reach Hyperliquid as an unlisted coin.
    // HL answers `500 / null`, `handleHyperliquidErrors` matches "server
    // error" and retries 10x with a 10s sleep: ~93s and 10x the info weight
    // burnt on a call that can never succeed, ending in an opaque reason.
    // Every other dash-form exchange (okx/coinbase/kucoin) rejects an unknown
    // symbol in one attempt with a readable reason — match that.
    const coin = await this.resolveCoin(symbol)
    if (coin === null) {
      return this.returnBad(timeProfile)(
        new Error(`Unknown Hyperliquid pair ${symbol}`),
      )
    }
    return this.infoClient
      .candleSnapshot({
        coin,
        // Every width but the two merged above has the same name here.
        interval: interval as Exclude<
          ExchangeIntervals,
          ExchangeIntervals.sixH | ExchangeIntervals.oneMonth
        >,
        startTime: +from,
        endTime: +to,
      })
      .then(async (result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')

        const data = result
        return this.returnGood<CandleResponse[]>(timeProfile)(
          data.map((d) => ({
            open: `${d.o}`,
            high: `${d.h}`,
            low: `${d.l}`,
            close: `${d.c}`,
            volume: `${d.v}`,
            time: +d.t,
          })),
        )
      })
      .catch(
        this.handleHyperliquidErrors(
          this.getCandles,
          symbol,
          interval,
          from,
          to,
          countData,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async getAllPrices(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<AllPricesResponse[]>> {
    // Mids are global market data, so a short-TTL cache + in-flight coalescing
    // lets a burst of overlapping callers (latestPrice per symbol,
    // getExchangeInfo, *_getAllExchangeInfo) reuse ONE dex fan-out instead of
    // each re-running it — cutting the per-IP info-call rate that drives HL's
    // 429 throttling. OFF by default (HL_ALLMIDS_CACHE_MS=0); behaviour with
    // the cache disabled is identical to the pre-cache code path below.
    const cache = HyperliquidMidsCache.getInstance()
    const cacheKey = `${this.demo ? 'testnet' : 'mainnet'}:${
      this.futures ? 'futures' : 'spot'
    }`
    const QUEUE_TIMEOUT = '__HL_ALLMIDS_QUEUE_TIMEOUT__'

    if (cache.enabled) {
      const fresh = cache.peekFresh(cacheKey)
      if (fresh) return this.returnGood<AllPricesResponse[]>(timeProfile)(fresh)
    }

    // Runs the full fan-out and returns the FINAL, filtered price array
    // (identical to the uncached result); throws on hard failure. Only one of
    // these executes for a burst of concurrent callers when caching is on.
    const compute = async (): Promise<AllPricesResponse[]> => {
      const res: AllPricesResponse[] = []
      // Default allMids() returns HL native (perp + spot). For builder dexes
      // we have to call once per dex with { dex: name }. Calls are
      // serialized through checkLimits — running them in parallel triggers
      // 429 on Hyperliquid.
      const dexNames = this.futures
        ? await HyperliquidAssets.getInstance().listDexNames()
        : []
      const targets: Array<string | undefined> = [undefined, ...dexNames]
      const allMidsResults: Record<string, string>[] = []
      timeProfile = this.startProfilerTime(timeProfile, 'exchange')
      for (const dex of targets) {
        timeProfile =
          (await this.checkLimits('getAllMids', 2, timeProfile)) || timeProfile
        if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
          const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
          if (diff >= this.timeout) {
            Logger.error(
              `Hyperliquid Queue time is too long ${diff / 1000} getAllPrices ${
                this.usdm ? 'usdm' : 'coinm'
              }`,
            )
            throw new Error(QUEUE_TIMEOUT)
          }
        }
        try {
          const part = (await (dex
            ? this.infoClient.allMids({ dex })
            : this.infoClient.allMids())) as Record<string, string>
          allMidsResults.push(part)
        } catch (e) {
          Logger.error(
            `Hyperliquid allMids failed for ${dex ?? 'HL native'}: ${(e as Error)?.message ?? e}`,
          )
        }
      }
      timeProfile = this.endProfilerTime(timeProfile, 'exchange')
      const merged: Record<string, string> = Object.assign(
        {},
        ...allMidsResults,
      )
      const data = Object.entries(merged).filter(([n]) =>
        this.futures
          ? !n.includes('/') && !n.startsWith('@')
          : n.startsWith('@') || n.includes('/'),
      )
      await Promise.all(
        data.map(async (o) =>
          res.push({
            pair: await this.getPairByCoin(o[0]),
            price: +o[1],
          }),
        ),
      )
      return res.filter((p) => !p.pair.startsWith('@'))
    }

    try {
      let data: AllPricesResponse[]
      if (cache.enabled) {
        let flight = cache.inFlight(cacheKey)
        if (!flight) {
          flight = compute()
          // track() records the result on success and always terminates its
          // derived chains with .catch(() => {}) — a rejected fan-out cannot
          // become an unhandled rejection (bug #93).
          cache.track(cacheKey, flight)
        }
        data = await flight
      } else {
        data = await compute()
      }
      return this.returnGood<AllPricesResponse[]>(timeProfile)(data)
    } catch (e) {
      // Under a 429 burst, optionally keep serving the last good mids
      // (HL_ALLMIDS_STALE_MS) so users don't see degraded prices; no-op when
      // stale-serving is disabled.
      const stale = cache.peekStale(cacheKey)
      if (stale) {
        Logger.warn(
          `Hyperliquid allMids fetch failed (${
            (e as Error)?.message ?? e
          }); serving stale mids`,
        )
        return this.returnGood<AllPricesResponse[]>(timeProfile)(stale)
      }
      if ((e as Error)?.message === QUEUE_TIMEOUT) {
        return this.returnBad(timeProfile)(new Error('Response timeout'))
      }
      return this.handleHyperliquidErrors(
        this.getAllPrices,
        this.endProfilerTime(timeProfile, 'exchange'),
      )(new HyperliquidError(e?.body?.msg ?? e.message, 0))
    }
  }

  async futures_changeMarginType(
    symbol: string,
    margin: MarginType,
    leverage: number,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<MarginType>> {
    try {
      if (!this.futures) {
        return this.errorFutures(timeProfile)
      }
      timeProfile =
        (await this.checkLimits('updateLeverage', 1, timeProfile)) ||
        timeProfile
      timeProfile = this.startProfilerTime(timeProfile, 'exchange')
      if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
        const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
        if (diff >= this.timeout) {
          Logger.error(
            `Hyperliquid Queue time is too long ${diff / 1000} futures_changeMarginType ${
              this.usdm ? 'usdm' : 'coinm'
            }`,
          )
          return this.returnBad(timeProfile)(new Error('Response timeout'))
        }
      }
      const info = await HyperliquidAssets.getInstance().getFuturesInfo(symbol)
      let effectiveMargin = margin
      if (info?.onlyIsolated && margin === MarginType.CROSSED) {
        Logger.warn(
          `Hyperliquid ${symbol} only supports isolated margin (onlyIsolated); coercing CROSSED → ISOLATED`,
        )
        effectiveMargin = MarginType.ISOLATED
      }
      return await this.exchangeClient
        .updateLeverage(
          {
            asset: +(await this.getCoinByPair(symbol, true)),
            isCross: effectiveMargin === MarginType.CROSSED,
            leverage,
          },
          {
            vaultAddress: this.subaccount ? (this.key as `0x${string}`) : null,
          },
        )
        .then(() => {
          timeProfile = this.endProfilerTime(timeProfile, 'exchange')
          return this.returnGood<MarginType>(timeProfile)(effectiveMargin)
        })
    } catch (e) {
      this.handleHyperliquidErrors(
        this.futures_changeMarginType,
        symbol,
        margin,
        leverage,
        this.endProfilerTime(timeProfile, 'exchange'),
      )(new HyperliquidError(e?.body?.msg ?? e.message, 0))
    }
  }

  async futures_getHedge(
    _symbol?: string,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<boolean>> {
    if (!this.futures) {
      return this.errorFutures(timeProfile)
    }
    //Hedge is not supported on Hyperliquid yet, always false
    return this.returnGood<boolean>(timeProfile)(false)
  }

  async futures_setHedge(
    _value: boolean,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<boolean>> {
    if (!this.futures) {
      return this.errorFutures(timeProfile)
    }
    //Hedge is not supported on Hyperliquid yet, always false
    return this.returnGood<boolean>(timeProfile)(false)
  }

  async futures_leverageBracket(): Promise<BaseReturn<LeverageBracket[]>> {
    const all = await this.getAllExchangeInfo()
    if (all.status === StatusEnum.notok) {
      return all
    }
    return this.returnGood<LeverageBracket[]>(all.timeProfile)(
      all.data.map((a) => ({
        symbol: a.pair,
        leverage: a.maxLeverage ? +a.maxLeverage : 100,
        step: a.stepLeverage ? +a.stepLeverage : 1,
        min: a.minLeverage ? +a.minLeverage : 1,
      })),
    )
  }

  async getApiPermission(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<boolean>> {
    return this.returnGood<boolean>(timeProfile)(true)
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
   * Cancel by the VENUE order id — the `orderId` this connector reports for
   * every Hyperliquid order (`oid`). The cloid path (`cancelOrder`) cannot take
   * one: Hyperliquid rejects a non-hex cloid with "422 Failed to deserialize",
   * and orders placed outside Gainium have no cloid at all. A cloid-shaped id
   * is still accepted and routed to `cancelOrder`, so callers that already send
   * the client id keep working.
   */
  async cancelOrderByOrderIdAndSymbol(
    order: {
      symbol: string
      orderId: string
    },
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<CommonOrder>> {
    const id = `${order.orderId}`
    if (/^0x[0-9a-f]{32}$/i.test(id)) {
      return await this.cancelOrder(
        { symbol: order.symbol, newClientOrderId: id },
        timeProfile,
      )
    }
    if (!/^\d+$/.test(id)) {
      return this.returnBad(timeProfile)(
        new Error(`Invalid Hyperliquid order id ${id}`),
      )
    }
    timeProfile =
      (await this.checkLimits('futuresCancelOrder', 1, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
      const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
      if (diff >= this.timeout) {
        Logger.error(
          `Hyperliquid Queue time is too long ${diff / 1000} cancelOrderByOrderIdAndSymbol ${
            this.usdm ? 'usdm' : 'coinm'
          }`,
        )
        return this.returnBad(timeProfile)(new Error('Response timeout'))
      }
    }
    const cancel = {
      a: +(await this.getCoinByPair(order.symbol, true)),
      o: Number(id),
    }
    return this.exchangeClient
      .cancel(
        {
          cancels: [cancel],
        },
        { vaultAddress: this.subaccount ? (this.key as `0x${string}`) : null },
      )
      .then(async (r: any) => {
        const result: CancelOrderResponse = r
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (result.response.data.statuses[0] === 'success') {
          return await this.getOrder(
            { symbol: order.symbol, newClientOrderId: id },
            timeProfile,
            '',
            true,
          )
        }
        return this.handleHyperliquidErrors(
          this.cancelOrderByOrderIdAndSymbol,
          order,
          this.endProfilerTime(timeProfile, 'exchange'),
        )(new HyperliquidError(result.response.data.statuses[0].error, 1))
      })
      .catch(
        this.handleHyperliquidErrors(
          this.cancelOrderByOrderIdAndSymbol,
          order,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /** Get exchange info for all pairs
   * @return {Promise<BaseReturn<(ExchangeInfo & {pair: string})[]>>} Exchange info about all pair
   */

  async getAllExchangeInfo(): Promise<
    BaseReturn<
      (ExchangeInfo & {
        pair: string
        maxLeverage?: string
        stepLeverage?: string
        minLeverage?: string
      })[]
    >
  > {
    if (this.futures) {
      return this.futures_getAllExchangeInfo()
    }
    return this.spot_getAllExchangeInfo()
  }

  protected updateMaxFiguresInPrice(
    p: number | string,
    orderId: string,
    symbol: string,
  ): string {
    if (
      !`${p}`.includes('.') ||
      `${p}`.length - 1 <= HyperliquidExchange.MAX_FIGURES
    ) {
      return `${p}`
    }
    const price = (+`${p}`).toFixed(12)
    let updatedPrice = ''
    let figuresCount = 0
    for (let i = 0; i < price.length; i++) {
      if (figuresCount >= HyperliquidExchange.MAX_FIGURES) {
        break
      }
      updatedPrice = `${updatedPrice}${price[i]}`
      if (price[i] !== '0' || figuresCount > 0) {
        if (price[i] === '.') {
          continue
        }
        figuresCount++
      }
    }
    const pricePrecision = `${updatedPrice}`.includes('.')
      ? `${updatedPrice}`.split('.')[1].length
      : 0
    const result = (+updatedPrice).toFixed(pricePrecision)
    if (result !== `${p}`) {
      Logger.warn(
        `Price ${p} updated to ${result} to match max figures limit. Order ID: ${orderId}, Symbol: ${symbol}`,
      )
    }
    return result
  }

  private calculatePricePrecision(
    market: Market,
    sizeDecimals: number,
    pair: string,
    allPrices: AllPricesResponse[],
  ) {
    const MAX_DECIMALS =
      market === 'futures'
        ? HyperliquidExchange.MAX_DECIMALS_FUTURES
        : HyperliquidExchange.MAX_DECIMALS_SPOT
    const maxDecimals = Math.max(0, MAX_DECIMALS - sizeDecimals)
    let pricePrecision = maxDecimals
    const find = allPrices.find((p) => p.pair === pair)
    if (find && find.price > 0) {
      const price = find.price.toFixed(12)
      let sliceIndex = price.length
      let figuresCount = 0
      let decimals = -1
      let shouldCountFigures = false
      for (let i = 0; i < price.length; i++) {
        if (
          decimals > maxDecimals ||
          figuresCount >= HyperliquidExchange.MAX_FIGURES
        ) {
          break
        }
        const hasDot = decimals >= 0
        if (hasDot) {
          decimals++
        }
        if (
          price[i] !== '0' ||
          (hasDot && shouldCountFigures) ||
          figuresCount > 0
        ) {
          if (price[i] === '.') {
            decimals = 0
            continue
          }
          shouldCountFigures = true
          figuresCount++
          sliceIndex = i + 1
        }
      }
      const splitPrice = price.slice(0, sliceIndex).split('.')
      const lastFigureIndex = splitPrice[1] ? splitPrice[1].length : 0
      pricePrecision = Math.min(lastFigureIndex, maxDecimals)
    }

    return pricePrecision
  }

  async futures_getAllExchangeInfo(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<
    BaseReturn<
      (ExchangeInfo & {
        pair: string
        maxLeverage?: string
        stepLeverage?: string
        minLeverage?: string
      })[]
    >
  > {
    const res: (ExchangeInfo & {
      pair: string
      maxLeverage?: string
      stepLeverage?: string
      minLeverage?: string
    })[] = []

    try {
      timeProfile =
        (await this.checkLimits('getMeta', 20, timeProfile)) || timeProfile
      const allPrices = await this.getAllPrices(timeProfile)
      if (allPrices.status === StatusEnum.notok) {
        return allPrices
      }

      if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
        const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
        if (diff >= this.timeout) {
          Logger.error(
            `Hyperliquid Queue time is too long ${diff / 1000} futures_getAllExchangeInfo ${
              this.usdm ? 'usdm' : 'coinm'
            }`,
          )
          return this.returnBad(timeProfile)(new Error('Response timeout'))
        }
      }
      timeProfile = this.startProfilerTime(timeProfile, 'exchange')
      const assets = await HyperliquidAssets.getInstance().listFuturesAssets()
      timeProfile = this.endProfilerTime(timeProfile, 'exchange')
      assets
        .filter((a) => !a.isDelisted)
        .forEach((a) => {
          const minAmount =
            a.szDecimals === 0 ? 1 : +`0.${'0'.repeat(a.szDecimals - 1)}1`
          // baseAsset.name carries the dex prefix (e.g. 'xyz:HYUNDAI') so
          // downstream balance/position trackers can't accidentally aggregate
          // a builder-dex position with HL native or with another dex that
          // happens to list the same coin. HL native stays bare ('BTC').
          const baseAssetName = aliasToken(a.code)
          const priceAssetPrecision = this.calculatePricePrecision(
            'futures',
            a.szDecimals,
            a.pair,
            allPrices.data,
          )
          res.push({
            code: a.code,
            pair: a.pair,
            // Authoritative class from Hyperliquid perpCategories (undefined =>
            // main-app defaults to crypto). No heuristics.
            assetClass: a.assetClass,
            baseAsset: {
              minAmount,
              maxAmount: 0,
              step: minAmount,
              name: baseAssetName,
              maxMarketAmount: 0,
            },
            quoteAsset: {
              minAmount: 10,
              name: a.quoteAsset,
            },
            maxOrders: 200,
            priceAssetPrecision,
            minLeverage: '1',
            maxLeverage: `${a.maxLeverage}`,
          })
        })
    } catch (e) {
      return this.handleHyperliquidErrors(
        this.futures_getAllExchangeInfo,
        this.endProfilerTime(timeProfile, 'exchange'),
      )(new HyperliquidError(e?.body?.msg ?? e.message, 0))
    }

    return this.returnGood<typeof res>(timeProfile)(res)
  }
  async spot_getAllExchangeInfo(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<
    BaseReturn<
      (ExchangeInfo & {
        pair: string
      })[]
    >
  > {
    const allPrices = await this.getAllPrices(timeProfile)
    if (allPrices.status === StatusEnum.notok) {
      return allPrices
    }
    timeProfile =
      (await this.checkLimits('getSpotMeta', 20, timeProfile)) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
      const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
      if (diff >= this.timeout) {
        Logger.error(
          `Hyperliquid Queue time is too long ${diff / 1000} spot_getAllExchangeInfo ${
            this.usdm ? 'usdm' : 'coinm'
          }`,
        )
        return this.returnBad(timeProfile)(new Error('Response timeout'))
      }
    }
    return this.infoClient
      .spotMeta()
      .then(async (result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')

        const pairs = result.universe
        const tokens = result.tokens
        // Refresh the display map from the tokens we just fetched (raw names),
        // so the pair listing normalizes consistently even if this runs before
        // an updateAssets() refresh.
        tokenDisplayMap = buildTokenDisplayMap(tokens)
        // Warm the ticker→assetClass map so spot RWA/equity pairs (AAPL, TSLA,
        // …) get classified as stocks. Hyperliquid only classifies TradFi on
        // the perp side (perpCategories); we cross-reference it onto spot by
        // ticker. See spotAssetClass().
        await HyperliquidAssets.getInstance().ensureAssetClasses()

        return this.returnGood<
          (ExchangeInfo & {
            pair: string
          })[]
        >(timeProfile)(
          pairs
            .map((d, i) => {
              const base = tokens.find((t) => t.index === d.tokens[0])
              const quote = tokens.find((t) => t.index === d.tokens[1])
              if (!base || !quote) {
                return null
              }

              // isCanonical is read off the RAW token before we alias its name.
              const canonical =
                !!base.isCanonical || (base.fullName ?? '').startsWith('Unit ')
              base.name = aliasToken(base.name)
              quote.name = aliasToken(quote.name)
              // Previously we HID un-curated HIP-1 spot tokens that namesquat a
              // TradFi ticker (AAPL/TSLA/…). Instead we surface every pair and let
              // the dashboard filter/annotate them: `isCanonical` drives the
              // pair-picker "Canonical only" toggle (HL-canonical or Unit-bridged
              // = canonical; permissionless HIP-1 = non-canonical). We still reuse
              // the perpCategories cross-reference (Unit-guarded) to classify
              // equity/commodity spot tokens so they land under the right tab.
              const assetClass =
                HyperliquidAssets.getInstance().spotNamesquatClass(
                  base.name,
                  base.fullName,
                )
              const minAmountBase =
                base.szDecimals === 0
                  ? 1
                  : +`0.${'0'.repeat(base.szDecimals - 1)}1`

              const pricePrecision = this.calculatePricePrecision(
                'spot',
                base.szDecimals,
                `${base.name}-${quote.name}`,
                allPrices.data,
              )

              const res = {
                code: d.name,
                pair: `${base.name}-${quote.name}`,
                assetClass,
                isCanonical: canonical,
                baseAsset: {
                  minAmount: minAmountBase,
                  maxAmount: 0,
                  step: minAmountBase,
                  name: base.name,
                  maxMarketAmount: 0,
                },
                quoteAsset: {
                  minAmount: 10,
                  name: quote.name,
                  precision: quote.szDecimals,
                },
                maxOrders: 200,
                priceAssetPrecision: pricePrecision,
              }
              return res
            })
            .filter((r) => r !== null),
        )
      })
      .catch(
        this.handleHyperliquidErrors(
          this.spot_getAllExchangeInfo,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async getBalance(): Promise<BaseReturn<FreeAsset>> {
    if (this.futures) {
      return await this.futures_getBalance()
    }
    return await this.spot_getBalance()
  }

  /** Bybit get balance
   * get user account info from bybit and look for necessary balances
   *
   * @returns {Promise<BaseReturn<FreeAsset>>}
   */
  async spot_getBalance(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<FreeAsset>> {
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    const res: FreeAsset = []

    try {
      timeProfile =
        (await this.checkLimits('getSpotClearinghouseState', 2, timeProfile)) ||
        timeProfile
      timeProfile = this.startProfilerTime(timeProfile, 'exchange')
      if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
        const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
        if (diff >= this.timeout) {
          Logger.error(
            `Hyperliquid Queue time is too long ${diff / 1000} spot_getBalance ${
              this.usdm ? 'usdm' : 'coinm'
            }`,
          )
          return this.returnBad(timeProfile)(new Error('Response timeout'))
        }
      }
      // Warm the token display map so wrapped wallet assets normalize to the
      // same ticker the pair base uses (UBTC->BTC, UETH->ETH, …). Without
      // this, balance.asset ('UBTC') never matches the aliased pair base
      // ('BTC') and consumers that reconcile by string-equality read 0 — the
      // user can't sell their spot balance and bot forms show no funds
      // (forum #4860).
      await HyperliquidAssets.getInstance().ensureSpotAssets()
      const get = await this.infoClient.spotClearinghouseState({
        user: this._key,
      })
      timeProfile = this.endProfilerTime(timeProfile, 'exchange')

      const data = get.balances
      data.map((b) => {
        // Hyperliquid spot `hold` is nominally the amount reserved by open
        // orders and should be >= 0, but the API can return a NEGATIVE hold on
        // spot-perp / builder-dex wallets (observed live: USDC total=59953
        // hold=-85125, USDT0 total=0 hold=-89572). The old
        // `free = total - hold` then INFLATED free by the absolute hold — the
        // account showed USDC free=145078 instead of the real 59953 and USDT
        // free=89572 with nothing actually held — and `locked = hold` went
        // negative. `total` is the authoritative spot balance, so clamp hold to
        // >= 0: locked is never negative, free never exceeds the real total,
        // and free + locked === total for every asset.
        const locked = Math.max(0, +b.hold || 0)
        const free = Math.max(0, (+b.total || 0) - locked)
        res.push({
          asset: aliasToken(b.coin),
          free,
          locked,
        })
      })
    } catch (e) {
      return this.handleHyperliquidErrors(
        this.futures_getBalance,
        this.endProfilerTime(timeProfile, 'exchange'),
      )(new HyperliquidError(e?.body?.msg ?? e.message, 0))
    }

    return this.returnGood<FreeAsset>(timeProfile)(res)
  }

  /**
   * Convert Hyperliquid order to Common order
   *
   * @param {BybitOrderStatus} order to convert
   * @param {boolean} needFills is needed to query fills
   * @returns {Promise<CommonOrder>} Common order result
   */
  private async convertOrder(
    order?: OrderResponseFound['order']['order'],
    status?: OrderResponseFound['order']['status'],
    timestamp?: number,
    filledPrice?: string,
    /**
     * The fee Hyperliquid charged, already normalised from the order's fills.
     * Hyperliquid states the fee per FILL (`fee` + `feeToken`) and nowhere on
     * the resting-order struct, so it can only be supplied by a caller that
     * fetched the fills — which the `getOrder` path already does to recover
     * the real fill price.
     */
    fee?: OrderFeeFields,
    /**
     * The executed size read from the order's fills, when they prove less
     * traded than `origSz - sz` (spec 041). Absent ⇒ `origSz - sz`.
     */
    executedFromFills?: number,
  ): Promise<CommonOrder> {
    const orderStatus: OrderStatusType =
      status === 'open' ? 'NEW' : status === 'filled' ? 'FILLED' : 'CANCELED'

    const orderType: OrderTypeT =
      order.orderType === 'Market' ? 'MARKET' : 'LIMIT'
    // Hyperliquid's `sz` on a resting order is the REMAINING size, not the
    // executed size. `cummulativeQuoteQty` is defined as the EXECUTED quote
    // notional, so it must be priced off origSz - sz. The old
    // `limitPx * sz` reported the remaining notional instead: full notional
    // for an untouched open order, 0 for a fully filled one, and for a
    // canceled partially-filled TP the remainder's notional against a tiny
    // executedQty — main-app derives price as cummulativeQuoteQty /
    // executedQty from these fields, which booked one live deal at a phantom
    // ~18x price and +$684 profit on a $40 position (2026-08-26).
    // For a LIMIT order the limit price bounds every fill, so it is a safe
    // stand-in when no fills-derived price is available. A MARKET order's
    // limitPx is the slippage-padded request price (sent as a GTC limit) —
    // nothing traded there — so without a real fill price report 0 and let the consumer
    // fall back to the price it already knows (same shape as bug #426).
    const executed = executedFromFills ?? +order.origSz - +order.sz
    let quote =
      +(filledPrice || (orderType === 'LIMIT' ? order.limitPx : 0)) * executed
    if (isNaN(quote) || !isFinite(quote)) {
      quote = 0
    }
    const response: CommonOrder = {
      ...(fee ?? {}),
      symbol: await this.getPairByCoin(order.coin),
      orderId: order.oid,
      clientOrderId: order.cloid,
      transactTime: order.timestamp,
      updateTime: timestamp || order.timestamp,
      price: filledPrice || order.limitPx,
      origQty: order.origSz,
      executedQty: `${executed}`,
      cummulativeQuoteQty: `${quote}`,
      status: orderStatus,
      type: orderType,
      side: order.side === 'A' ? 'SELL' : 'BUY',
      fills: [],
    }
    return response
  }

  private async convertPosition(
    position: hl.AssetPosition,
  ): Promise<PositionInfo> {
    return {
      symbol: await this.getPairByCoin(position.position.coin),
      initialMargin: position.position.marginUsed,
      maintMargin: position.position.marginUsed,
      unrealizedProfit: position.position.unrealizedPnl,
      positionInitialMargin: position.position.marginUsed,
      openOrderInitialMargin: position.position.marginUsed,
      leverage: `${position.position.leverage.value}`,
      isolated: position.position.leverage.type === 'isolated',
      entryPrice: position.position.entryPx,
      maxNotional: '',
      positionSide:
        +position.position.szi > 0 ? PositionSide.LONG : PositionSide.SHORT,
      positionAmt: `${Math.abs(+position.position.szi)}`,
      notional: '',
      isolatedWallet: '',
      updateTime: +new Date(),
      bidNotional: '',
      askNotional: '',
    }
  }

  /**
   * Handle errors from Hyperliquid API<br/>
   *
   * If error code is in {@link BybitExchange#retryErrors} and attempt is less than {@link BybitExchange#retry} - retry action
   */
  protected handleHyperliquidErrors<T>(
    cb: (...args: any[]) => Promise<T>,
    ...args: any[]
  ) {
    return async (
      e: Error & {
        code: number
        response?: string
      },
    ) => {
      const tls =
        'Client network socket disconnected before secure TLS connection was established'.toLowerCase()
      const timeProfile: TimeProfile = args[args.length - 1]
      const restApiNotEnabled = 'Rest API trading is not enabled'.toLowerCase()
      const cannotCancel =
        'Can not cancel order, please try again later'.toLowerCase()
      const unknownError = 'unknown error'.toLowerCase()
      const bad = 'Bad Request'.toLowerCase()
      const msg = `${
        (e as { body?: { msg?: string } })?.body?.msg || e.message
      }`.toLowerCase()
      if (
        this.retryErrors.includes(`${e.code}`) ||
        msg.indexOf('request timestamp expired') !== -1 ||
        msg.indexOf('Internal System Error'.toLowerCase()) !== -1 ||
        msg.indexOf('Forbidden') !== -1 ||
        msg.indexOf(bad) !== -1 ||
        msg.indexOf('Server Timeout'.toLowerCase()) !== -1 ||
        msg.indexOf('Server error'.toLowerCase()) !== -1 ||
        msg.indexOf('fetch failed'.toLowerCase()) !== -1 ||
        msg.indexOf('getaddrinfo'.toLowerCase()) !== -1 ||
        msg.indexOf('outside of the recvWindow'.toLowerCase()) !== -1 ||
        msg.indexOf('recv_window'.toLowerCase()) !== -1 ||
        msg.indexOf('socket hang up'.toLowerCase()) !== -1 ||
        msg.indexOf('Too many visits'.toLowerCase()) !== -1 ||
        msg.indexOf('too many requests'.toLowerCase()) !== -1 ||
        msg.indexOf('possible ip block'.toLowerCase()) !== -1 ||
        msg.indexOf('ETIMEDOUT'.toLowerCase()) !== -1 ||
        msg.indexOf('ECONNRESET'.toLowerCase()) !== -1 ||
        msg.indexOf('EAI_AGAIN'.toLowerCase()) !== -1 ||
        msg.indexOf('Gateway Time-out'.toLowerCase()) !== -1 ||
        msg.indexOf(tls) !== -1 ||
        msg.indexOf('timeout of 300000ms exceeded'.toLowerCase()) !== -1 ||
        msg.indexOf(restApiNotEnabled) !== -1 ||
        msg.indexOf(cannotCancel) !== -1 ||
        msg.indexOf(unknownError) !== -1 ||
        // Nonce collisions are pre-execution rejections (the action never ran),
        // so re-signing with a fresh, higher nonce is safe and self-heals the
        // "duplicate nonce" churn from concurrent same-signer requests across
        // the connector fleet. See ./nonce.ts.
        msg.indexOf('duplicate nonce') !== -1 ||
        msg.indexOf('invalid nonce') !== -1
      ) {
        if (timeProfile.attempts < this.retry) {
          if (msg.indexOf(restApiNotEnabled) !== -1) {
            Logger.warn(
              `Hyperliquid Rest API trading is not enabled sleep 10s ${timeProfile.attempts}`,
            )
            await sleep(10 * 1000)
          }
          if (msg.indexOf(unknownError) !== -1) {
            Logger.warn(
              `Hyperliquid Unknown Error sleep 3s ${timeProfile.attempts}`,
            )
            await sleep(3 * 1000)
          }
          if (msg.indexOf('request timestamp expired') !== -1) {
            Logger.warn(
              `Hyperliquid Request timestamp sleep 5s ${timeProfile.attempts}`,
            )
            await sleep(5 * 1000)
          }
          if (msg.indexOf('recv_window') !== -1) {
            Logger.warn(
              `Hyperliquid recv_window sleep 5s ${timeProfile.attempts}`,
            )
            await sleep(5 * 1000)
          }
          if (
            msg.indexOf('Too many visits'.toLowerCase()) !== -1 ||
            `${e.code}` === '429'
          ) {
            const time = 1000
            Logger.log(
              `Hyperliquid Too many visits wait ${time}s ${timeProfile.attempts} ${
                cb.name
              } ${this.key}`,
            )
            await sleep(time)
          }
          if (msg.indexOf('too many requests'.toLowerCase()) !== -1) {
            const time = 1000
            if (timeProfile.attempts > 1) {
              Logger.log(
                `Hyperliquid too many requests wait ${time}ms ${
                  timeProfile.attempts
                } ${cb.name} ${this.key}`,
              )
            }
            await sleep(time)
          }
          if (`${e.code}` === '403') {
            const time = 60000 + (timeProfile.attempts - 1) * 1000
            Logger.log(
              `Hyperliquid 403 block wait ${time}s ${timeProfile.attempts} ${
                cb.name
              } ${this.key}`,
            )
            await sleep(time)
          }
          if (msg.indexOf('Gateway Time-out'.toLowerCase()) !== -1) {
            Logger.log(
              `Hyperliquid Gateway Time-out wait 5s ${timeProfile.attempts}`,
            )
            await sleep(5000)
          }
          if (msg.indexOf(bad) !== -1) {
            Logger.log(
              `Hyperliquid Bad Request wait 0.1s ${timeProfile.attempts}`,
            )
            await sleep(100)
          }
          if (msg.indexOf('socket hang up'.toLowerCase()) !== -1) {
            const time = 2000 + (timeProfile.attempts - 1) * 1000
            Logger.log(
              `Hyperliquid socket hang up wait ${time}s ${timeProfile.attempts}`,
            )
            await sleep(time)
          }
          if (msg.indexOf('Internal System Error'.toLowerCase()) !== -1) {
            Logger.log(
              `Hyperliquid Internal System Error wait 10s ${timeProfile.attempts}`,
            )
            await sleep(10000)
          }
          if (msg.indexOf('Server Timeout'.toLowerCase()) !== -1) {
            Logger.log(
              `Hyperliquid Server Timeout wait 10s ${timeProfile.attempts}`,
            )
            await sleep(10000)
          }
          if (msg.indexOf('Server error'.toLowerCase()) !== -1) {
            Logger.log(
              `Hyperliquid Server error wait 10s ${timeProfile.attempts}`,
            )
            await sleep(10000)
          }
          if (msg.indexOf('Server Timeout'.toLowerCase()) !== -1) {
            Logger.log(`Hyperliquid Forbidden wait 10s ${timeProfile.attempts}`)
            await sleep(10000)
          }
          if (msg.indexOf('possible ip block'.toLowerCase()) !== -1) {
            Logger.log(
              `Hyperliquid Possible ip block wait 10s ${timeProfile.attempts}`,
            )
            await sleep(10000)
          }
          if (msg.indexOf('ETIMEDOUT'.toLowerCase()) !== -1) {
            Logger.log(`Hyperliquid Timeout wait 10s ${timeProfile.attempts}`)
            await sleep(10000)
          }
          if (msg.indexOf('ECONNRESET'.toLowerCase()) !== -1) {
            Logger.log(
              `Hyperliquid Connection reset wait 10s ${timeProfile.attempts}`,
            )
            await sleep(10000)
          }
          if (msg.indexOf('EAI_AGAIN'.toLowerCase()) !== -1) {
            Logger.log(`Hyperliquid EAI_AGAIN wait 10s ${timeProfile.attempts}`)
            await sleep(10000)
          }
          if (msg.indexOf('getaddrinfo'.toLowerCase()) !== -1) {
            Logger.log(
              `Hyperliquid getaddrinfo wait 2s ${timeProfile.attempts}`,
            )
            await sleep(2000)
          }
          if (msg.indexOf(tls) !== -1) {
            Logger.log(
              `Hyperliquid Timeout wait 10s tls error ${timeProfile.attempts}`,
            )
            await sleep(10000)
          }
          if (msg.indexOf(cannotCancel) !== -1) {
            Logger.log(
              `Hyperliquid Cannot cancel order wait 10s ${timeProfile.attempts}`,
            )
            await sleep(10000)
          }
          if (
            msg.indexOf('duplicate nonce') !== -1 ||
            msg.indexOf('invalid nonce') !== -1
          ) {
            Logger.warn(
              `Hyperliquid nonce collision, re-sign wait 0.2s ${timeProfile.attempts} ${cb.name} ${this.key}`,
            )
            await sleep(200)
          }
          timeProfile.attempts++
          args.splice(args.length - 1, 1, timeProfile)
          const newResult = await cb.bind(this)(...args)
          return newResult as T
        } else {
          return this.returnBad(timeProfile)(
            new Error(`${this.exchangeProblems}${msg}`),
          )
        }
      } else {
        // The SDK's wallet-dispatch rejection is bare ("unsupported wallet for
        // signing typed data") and reached the user's bot log verbatim, saying
        // nothing about which credential is wrong or what to do (Claus #551).
        // Append the instruction, keeping the SDK substring first and intact so
        // existing bot-error rules keyed on it still match.
        const message =
          msg.indexOf(HL_UNSUPPORTED_WALLET) !== -1
            ? `${msg} — the saved Hyperliquid API wallet private key is not a ` +
              `usable signing key, so no order, cancel or leverage change can ` +
              `be sent. Re-enter it on the Exchanges page. ${HL_SIGNING_KEY_HELP}`
            : msg
        return this.returnBad(timeProfile)(new Error(message))
      }
    }
  }

  /**
   * Check info from binance provider about limits and set them to {@link BybitExchange#info}
   * If limits exceeded - call {@link BybitExchange} function to wait to reset limits
   */
  protected async checkLimits(
    request: string,
    count?: number,
    timeProfile?: TimeProfile,
  ): Promise<TimeProfile | void> {
    if (timeProfile) {
      timeProfile = this.startProfilerTime(timeProfile, 'queue')
    }
    const limit = await limitHelper.addWeight(count)
    if (limit > 0) {
      Logger.warn(
        `Hyperliquid request must sleep for ${limit / 1000}s. Method: ${request}`,
      )
      await sleep(limit)
      await this.checkLimits(request, count)
    }
    if (timeProfile) {
      timeProfile = this.endProfilerTime(timeProfile, 'queue')
    }
    return timeProfile
  }

  getUsage() {
    return limitHelper.getUsage()
  }

  async getFundingRateHistory(
    symbol: string,
    from?: number,
    to?: number,
    limit?: number,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<FundingRateResponse[]>> {
    // Hyperliquid requires startTime; default to a 7d lookback when omitted.
    const endTime = to ? +to : +new Date()
    const startTime = from ? +from : endTime - 7 * 24 * 60 * 60 * 1000
    timeProfile =
      (await this.checkLimits('fundingHistory', 20, timeProfile)) || timeProfile
    // `fundingHistory` takes the coin, not the pair. Resolve strictly, same
    // as getCandles: an unknown symbol forwarded as a coin draws HL's
    // `500 / null` and 10 retries. Known pairs and already-coin symbols both
    // resolve; only unlisted garbage is rejected.
    const coin = await this.resolveCoin(symbol)
    if (coin === null) {
      return this.returnBad(timeProfile)(
        new Error(`Unknown Hyperliquid pair ${symbol}`),
      )
    }
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.infoClient
      .fundingHistory({
        coin,
        startTime,
        endTime,
      })
      .then((result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.returnGood<FundingRateResponse[]>(timeProfile)(
          (result ?? [])
            .map((r) => ({
              symbol,
              fundingRate: parseFloat(r.fundingRate),
              fundingTime: +r.time,
            }))
            // `limit` arrives as `null` (not `undefined`) when the caller omits
            // it — the controller defaults it to null — and `slice(0, null)`
            // coerces to `slice(0, 0)` and throws away every row. Every other
            // exchange happens to be safe because it uses `limit ?? <default>`.
            .slice(0, limit ?? undefined),
        )
      })
      .catch(
        this.handleHyperliquidErrors(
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
    _symbol: string,
    _fromId?: number,
    _startTime?: number,
    _endTime?: number,
  ): Promise<BaseReturn<TradeResponse[]>> {
    return this.returnGood<TradeResponse[]>(this.getEmptyTimeProfile())([])
  }
}

export default HyperliquidExchange
