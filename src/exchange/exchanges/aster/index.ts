import AbstractExchange, {
  type BookTicker,
  Exchange,
} from '../../abstractExchange'
import { noBookTicker, toBookTicker } from '../bookTicker'
import {
  AccountFill,
  BuilderApprovedUser,
  ExchangeAgent,
  AllPricesResponse,
  BaseReturn,
  CandleResponse,
  CommonOrder,
  ExchangeInfo,
  ExchangeIntervals,
  FreeAsset,
  FundingRateResponse,
  Futures,
  KeyPermissions,
  LeverageBracket,
  MarginType,
  OrderStatusType,
  OrderTypes,
  OrderTypeT,
  PositionInfo,
  PositionSide,
  RebateOverview,
  RebateRecord,
  StatusEnum,
  TimeProfile,
  TradeResponse,
  UserFee,
} from '../../types'
import { Logger } from '@nestjs/common'
import { sleep } from '../../../utils/sleepUtils'
import { futuresAssetBalance } from '../binance/futuresBalance'
import { pooledMarginFromBinance } from '../binance/pooledMargin'
import { binanceDeliveryTime } from '../../helpers/deliveryTime'
import { MONTH_STEP_MS } from '../../helpers/candleMonth'
import { pageCandleRange } from '../../helpers/candlePager'
import { normalizeOrderFees } from '../../helpers/orderFee'
import { binanceTradesToAccountFills } from '../binance/accountFills'
import { unknownPermissions } from '../../helpers/keyPermissions'
import {
  AsterClient,
  AsterError,
  AsterMarket,
  AsterParams,
  isAsterAddress,
  isAsterDemo,
} from './asterClient'
import {
  ASTER_DUPLICATE_CLIENT_ID_REASON,
  ASTER_MAX_CLIENT_ID_LENGTH,
  describeAsterRefusal,
} from './errors'
import limitHelper, { AsterLimiter } from './limit'

/** Most bars one `/fapi/v3/klines` call serves (P0 measured, F12). */
export const ASTER_CANDLE_PAGE_SIZE = 1500

/**
 * Builder fee we attach to a free user's orders, as a fraction (0.045 %).
 * Matches Hyperliquid's `FUTURES_BUILDER_FEE` (0.00045). Aster caps a builder
 * fee at 0.1 %.
 */
export const ASTER_FUTURES_BUILDER_FEE = 0.00045

const intervalMs: Record<ExchangeIntervals, number> = {
  [ExchangeIntervals.oneM]: 60_000,
  [ExchangeIntervals.threeM]: 3 * 60_000,
  [ExchangeIntervals.fiveM]: 5 * 60_000,
  [ExchangeIntervals.fifteenM]: 15 * 60_000,
  [ExchangeIntervals.thirtyM]: 30 * 60_000,
  [ExchangeIntervals.oneH]: 3_600_000,
  [ExchangeIntervals.twoH]: 2 * 3_600_000,
  [ExchangeIntervals.fourH]: 4 * 3_600_000,
  [ExchangeIntervals.sixH]: 6 * 3_600_000,
  [ExchangeIntervals.eightH]: 8 * 3_600_000,
  [ExchangeIntervals.twelveH]: 12 * 3_600_000,
  [ExchangeIntervals.oneD]: 24 * 3_600_000,
  [ExchangeIntervals.threeD]: 3 * 24 * 3_600_000,
  [ExchangeIntervals.oneW]: 7 * 24 * 3_600_000,
  [ExchangeIntervals.oneMonth]: MONTH_STEP_MS,
}

/**
 * v1 lists only symbols whose name is printable ASCII. Five mainnet perps are
 * named in Chinese characters (F12); every hop between here and the user
 * (Redis channel names, ClickHouse series keys, URLs, the dashboard) would have
 * to agree on their encoding byte for byte, and they are a handful of meme
 * perps. Filtered out of exchange info and prices until that is proven.
 */
export const isAsciiSymbol = (s: string) => /^[\x21-\x7e]+$/.test(`${s ?? ''}`)

/** `underlyingSubType` tags → our asset class. Absent → crypto. */
export const asterAssetClass = (sub?: string[]): ExchangeInfo['assetClass'] => {
  const tags = (sub ?? []).map((t) => `${t}`.toUpperCase())
  if (tags.includes('ETF')) return 'etf'
  if (tags.includes('STOCK')) return 'stock'
  if (tags.includes('COMMODITIES')) return 'commodity'
  return undefined
}

type AsterFilter = {
  filterType: string
  [k: string]: unknown
}

export type AsterSymbol = {
  symbol: string
  status: string
  contractType?: string
  deliveryDate?: number
  baseAsset: string
  quoteAsset: string
  marginAsset?: string
  underlyingSubType?: string[]
  /** Spot only: 0 = an ordinary pair, 1 = an outcome market. */
  symbolType?: number
  filters: AsterFilter[]
}

export type AsterOrder = {
  orderId: number | string
  symbol: string
  status: string
  clientOrderId: string
  price: string
  avgPrice?: string
  origQty: string
  executedQty: string
  cumQuote?: string
  cumBase?: string
  timeInForce?: string
  type: string
  reduceOnly?: boolean
  closePosition?: boolean
  side: 'BUY' | 'SELL'
  positionSide?: 'BOTH' | 'LONG' | 'SHORT'
  time?: number
  updateTime?: number
}

export type AsterTrade = {
  symbol: string
  id: number
  orderId: number
  side: 'BUY' | 'SELL'
  price: string
  qty: string
  commission: string
  commissionAsset: string
  time: number
  realizedPnl?: string
}

/** One exchange-info row, mapped as the Binance USDⓈ-M adapter maps it. */
export const asterSymbolToInfo = (
  pair: AsterSymbol,
  getPricePrecision: (tick: string) => number,
): ExchangeInfo & { pair: string } => {
  const f = (t: string) =>
    pair.filters?.find((x) => x.filterType === t) as Record<string, string>
  const lot = f('LOT_SIZE')
  const market = f('MARKET_LOT_SIZE')
  const notional = f('MIN_NOTIONAL') ?? f('NOTIONAL')
  const orders = f('MAX_NUM_ORDERS')
  const price = f('PRICE_FILTER')
  const percent = f('PERCENT_PRICE')
  return {
    pair: pair.symbol,
    baseAsset: {
      minAmount: parseFloat(`${lot?.minQty || '0'}`),
      step: parseFloat(`${lot?.stepSize || '0'}`),
      maxAmount: parseFloat(`${lot?.maxQty || '0'}`),
      name: pair.baseAsset,
      maxMarketAmount: parseFloat(`${market?.maxQty || lot?.stepSize || '0'}`),
    },
    quoteAsset: {
      minAmount: parseFloat(
        `${notional?.notional ?? notional?.minNotional ?? '0'}`,
      ),
      name: pair.quoteAsset,
    },
    maxOrders: +(orders?.limit ?? orders?.maxNumOrders ?? 0),
    assetClass: asterAssetClass(pair.underlyingSubType),
    priceAssetPrecision: getPricePrecision(`${price?.tickSize || '0.1'}`),
    deliveryTime: binanceDeliveryTime(
      pair.contractType as never,
      pair.deliveryDate,
    ),
    priceMultiplier: percent
      ? {
          up: parseFloat(`${percent.multiplierUp || '2'}`),
          down: parseFloat(`${percent.multiplierDown || '0'}`),
          decimals: parseFloat(`${percent.multiplierDecimal || 8}`),
        }
      : undefined,
  }
}

/** Order status/type as the platform's 4-state/2-type vocabulary. */
export const asterConvertOrder = (order: AsterOrder): CommonOrder => {
  const status = (s: string): OrderStatusType =>
    s === 'FILLED' ||
    s === 'CANCELED' ||
    s === 'NEW' ||
    s === 'PARTIALLY_FILLED'
      ? s
      : 'CANCELED'
  const type = (t: string): OrderTypeT =>
    t === 'LIMIT' || t === 'MARKET' ? t : 'MARKET'
  // Copied from the Binance USDⓈ-M mapping (same API shape, F1). `price` is
  // the average fill price once there is one, else the limit price.
  return {
    positionSide: order.positionSide,
    reduceOnly: order.reduceOnly,
    closePosition: order.closePosition,
    timeInForce:
      order.timeInForce === 'GTX' || order.timeInForce === 'GTD'
        ? 'GTC'
        : order.timeInForce,
    cumQuote: `${order.cumQuote}`,
    cumBase: 'cumBase' in order ? `${order.cumBase}` : '',
    cumQty: 'cumQuote' in order ? `${order.cumQuote}` : '',
    avgPrice: `${order.avgPrice}`,
    symbol: order.symbol,
    orderId: `${order.orderId}`,
    clientOrderId: order.clientOrderId,
    updateTime: order.updateTime ?? order.time,
    status: status(order.status),
    type: type(order.type),
    price: `${
      order.avgPrice &&
      +order.avgPrice &&
      !isNaN(+order.avgPrice) &&
      isFinite(+order.avgPrice)
        ? order.avgPrice
        : order.price
    }`,
    origQty: `${order.origQty}`,
    executedQty: `${order.executedQty}`,
    side: order.side,
  }
}

/**
 * The fee Aster charged for an order, from its trades. Aster may charge it in
 * ASTER rather than the quote coin (F18), so the asset is passed through as
 * the venue named it; resolving it is main-app's job, as with BNB on Binance.
 * A settled trade's `0` is a real zero (maker fee 0 on some tiers).
 */
export const asterOrderFees = (trades: AsterTrade[]) => ({
  ...normalizeOrderFees(
    trades.map((t) => ({ amount: t.commission, asset: t.commissionAsset })),
    'charge-positive',
    { zero: 'reported' },
  ),
  fills: trades.map((t) => ({
    price: `${t.price}`,
    qty: `${t.qty}`,
    commission: `${t.commission}`,
    commissionAsset: t.commissionAsset,
    tradeId: `${t.id}`,
  })),
})

type ExchangeInfoCache = {
  at: number
  demo: boolean
  data: AsterSymbol[]
}
/** One cache per REST host (futures / spot). */
const exchangeInfoCache = new Map<AsterMarket, ExchangeInfoCache>()
const exchangeInfoInflight = new Map<AsterMarket, Promise<AsterSymbol[]>>()
const EXCHANGE_INFO_TTL = 60_000

/** Test hook. */
export const resetAsterExchangeInfoCache = () => {
  exchangeInfoCache.clear()
  exchangeInfoInflight.clear()
}

/** REST paths of one Aster leg. */
export type AsterApiPaths = {
  exchangeInfo: string
  tickerPrice: string
  bookTicker: string
  klines: string
  aggTrades: string
  order: string
  openOrders: string
  allOpenOrders: string
  userTrades: string
  commissionRate: string
  builder: string
}

export const ASTER_FUTURES_PATHS: AsterApiPaths = {
  exchangeInfo: '/fapi/v3/exchangeInfo',
  tickerPrice: '/fapi/v3/ticker/price',
  bookTicker: '/fapi/v3/ticker/bookTicker',
  klines: '/fapi/v3/klines',
  aggTrades: '/fapi/v3/aggTrades',
  order: '/fapi/v3/order',
  openOrders: '/fapi/v3/openOrders',
  allOpenOrders: '/fapi/v3/allOpenOrders',
  userTrades: '/fapi/v3/userTrades',
  commissionRate: '/fapi/v3/commissionRate',
  builder: '/fapi/v3/builder',
}

class AsterExchange extends AbstractExchange implements Exchange {
  /** Builder fee attached to orders when `code` is set (see the constant). */
  static FUTURES_BUILDER_FEE = ASTER_FUTURES_BUILDER_FEE
  /** Signing HTTP client. Public so tests can stub transport and nonce. */
  client: AsterClient
  protected futures?: Futures
  /** Our builder address (main-app sends it as the broker code). */
  protected code?: string
  private retry = 10
  /** Which REST host this leg talks to. */
  protected market: AsterMarket = 'futures'
  /** REST paths of this leg. */
  protected api: AsterApiPaths = ASTER_FUTURES_PATHS
  /** The rate limiter of this leg's host. */
  protected limiter: AsterLimiter = limitHelper

  /**
   * Same positional tail as every adapter (key, secret, passphrase,
   * environment, keysType, okxSource, code, bybitHost, subaccount): the
   * factory always passes all of them, so the unused slots must stay.
   *
   * `key` = the user's MAIN wallet address; `secret` = the AGENT (API
   * wallet) private key. The agent address is derived from it.
   */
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
    this.futures = futures === Futures.null ? undefined : futures
    this.code = code || undefined
    this.client = new AsterClient({ user: key, agentKey: secret })
  }

  get usdm() {
    return this.futures === Futures.usdm
  }

  get coinm() {
    return false
  }

  get demo() {
    return isAsterDemo()
  }

  getUsage() {
    return this.limiter.getUsage()
  }

  /** Whether the shared (non-futures-only) methods serve this instance. */
  protected get supported() {
    return !!this.futures
  }

  /** The client that reaches the agent list (`/fapi/v3/agent`). */
  protected get agentClient(): AsterClient {
    return this.client
  }

  /** Called after every limiter decision; the connector wrapper publishes. */
  protected onUsage(): void {
    return
  }

  override returnGood<T>(
    timeProfile: TimeProfile,
    usage = this.limiter.getUsage(),
  ) {
    return (r: T) => ({
      status: StatusEnum.ok as StatusEnum.ok,
      data: r,
      reason: null,
      usage,
      timeProfile: { ...timeProfile, outcomingTime: +new Date() },
    })
  }

  override returnBad(
    timeProfile: TimeProfile,
    usage = this.limiter.getUsage(),
  ) {
    return (e: Error) => ({
      status: StatusEnum.notok as StatusEnum.notok,
      reason: e?.message ?? `${e}`,
      data: null,
      usage,
      timeProfile: { ...timeProfile, outcomingTime: +new Date() },
    })
  }

  protected async checkLimits(
    request: string,
    weight: number,
    orders: number,
    timeProfile: TimeProfile,
  ): Promise<TimeProfile> {
    timeProfile = this.startProfilerTime(timeProfile, 'queue')
    for (;;) {
      const wait = this.limiter.reserve(weight, orders)
      this.onUsage()
      if (wait <= 0) break
      Logger.warn(
        `Aster request must sleep for ${wait / 1000}s. Method: ${request}`,
      )
      await sleep(wait)
    }
    return this.endProfilerTime(timeProfile, 'queue')
  }

  protected notSupported<T>() {
    return this.returnBad(this.getEmptyTimeProfile())(
      new Error('Method not supported'),
    ) as BaseReturn<T>
  }

  protected errorFutures<T>(timeProfile = this.getEmptyTimeProfile()) {
    return this.returnBad(timeProfile)(
      new Error('Aster: only USDⓈ-M perpetuals are supported'),
    ) as BaseReturn<T>
  }

  /** An error from a venue call, as an AsterError plus its refusal policy. */
  private classify(e: unknown) {
    const err =
      e instanceof AsterError
        ? e
        : new AsterError(`${(e as Error)?.message ?? e}`, 0, 0)
    const refusal = describeAsterRefusal(
      err.code,
      err.venueMessage,
      err.httpStatus,
      err.retryAfterMs,
      this.market,
    )
    if (refusal.backoffMs) {
      // Rate-limited or banned: the whole process backs off, not this call.
      this.limiter.penalize(refusal.backoffMs)
      this.onUsage()
    }
    return { err, refusal }
  }

  /**
   * Run one venue call with limits, profiling and the refusal policy in
   * `errors.ts`: retryable refusals are retried (each attempt signs again with
   * a fresh nonce), everything else comes back NOTOK with the mapped reason.
   * Not for placements: a placement must never be re-sent blind, see
   * {@link AsterExchange#openOrder}.
   */
  protected async run<T>(
    label: string,
    weight: number,
    orders: number,
    exec: () => Promise<T>,
  ): Promise<BaseReturn<T>> {
    let tp = this.getEmptyTimeProfile()
    for (;;) {
      tp = await this.checkLimits(label, weight, orders, tp)
      if (tp.inQueueStartTime && tp.inQueueEndTime) {
        const diff = tp.inQueueEndTime - tp.inQueueStartTime
        if (diff >= this.timeout) {
          Logger.error(`Aster queue time is too long ${diff / 1000} ${label}`)
          return this.returnBad(tp)(new Error('Response timeout'))
        }
      }
      tp = this.startProfilerTime(tp, 'exchange')
      try {
        const r = await exec()
        tp = this.endProfilerTime(tp, 'exchange')
        return this.returnGood<T>(tp)(r)
      } catch (e) {
        tp = this.endProfilerTime(tp, 'exchange')
        const { err, refusal } = this.classify(e)
        if (refusal.retry && tp.attempts < this.retry) {
          Logger.warn(
            `Aster ${label} attempt ${tp.attempts} failed (${err.code} ${err.venueMessage}), retrying`,
          )
          if (refusal.waitMs) await sleep(refusal.waitMs)
          tp.attempts++
          continue
        }
        return this.returnBad(tp)(
          new Error(
            refusal.retry
              ? `${this.exchangeProblems}${refusal.reason}`
              : refusal.reason,
          ),
        )
      }
    }
  }

  // --- reads -------------------------------------------------------------

  private async fetchExchangeInfo(): Promise<AsterSymbol[]> {
    const now = Date.now()
    const market = this.market
    const cached = exchangeInfoCache.get(market)
    if (
      cached &&
      cached.demo === this.demo &&
      now - cached.at < EXCHANGE_INFO_TTL
    ) {
      return cached.data
    }
    let inflight = exchangeInfoInflight.get(market)
    if (!inflight) {
      inflight = this.client
        .publicRequest<{ symbols: AsterSymbol[] }>(this.api.exchangeInfo)
        .then((r) => {
          const entry = {
            at: Date.now(),
            demo: this.demo,
            data: r.data?.symbols ?? [],
          }
          exchangeInfoCache.set(market, entry)
          return entry.data
        })
        .finally(() => {
          exchangeInfoInflight.delete(market)
        })
      exchangeInfoInflight.set(market, inflight)
    }
    return inflight
  }

  /** Is this exchange-info row one we list? */
  protected isListed(s: AsterSymbol): boolean {
    return s.status === 'TRADING' && isAsciiSymbol(s.symbol)
  }

  /** Is a bare symbol name (a price row) one we list? */
  protected isListedName(symbol: string): boolean {
    return isAsciiSymbol(symbol)
  }

  /** Tradeable, ASCII-named symbols only (see {@link isAsciiSymbol}). */
  private async listedSymbols(): Promise<AsterSymbol[]> {
    return (await this.fetchExchangeInfo()).filter((s) => this.isListed(s))
  }

  async getAllExchangeInfo(): Promise<
    BaseReturn<(ExchangeInfo & { pair: string })[]>
  > {
    if (!this.supported) return this.errorFutures()
    return this.run('getAllExchangeInfo', 1, 0, async () =>
      (await this.listedSymbols()).map((s) =>
        asterSymbolToInfo(s, (t) => this.getPricePrecision(t)),
      ),
    )
  }

  async getExchangeInfo(symbol: string): Promise<BaseReturn<ExchangeInfo>> {
    if (!this.supported) return this.errorFutures()
    return this.run('getExchangeInfo', 1, 0, async () => {
      const s = (await this.listedSymbols()).find((x) => x.symbol === symbol)
      if (!s) {
        throw new AsterError(`Invalid symbol ${symbol}`, -1121, 400)
      }
      const { pair: _pair, ...info } = asterSymbolToInfo(s, (t) =>
        this.getPricePrecision(t),
      )
      return info
    })
  }

  async latestPrice(symbol: string): Promise<BaseReturn<number>> {
    return this.run('latestPrice', 1, 0, async () => {
      const r = await this.client.publicRequest<{ price: string }>(
        this.api.tickerPrice,
        { symbol },
      )
      return parseFloat(r.data.price)
    })
  }

  async getAllPrices(): Promise<BaseReturn<AllPricesResponse[]>> {
    return this.run('getAllPrices', 2, 0, async () => {
      const r = await this.client.publicRequest<
        { symbol: string; price: string }[]
      >(this.api.tickerPrice)
      return (r.data ?? [])
        .filter((p) => this.isListedName(p.symbol))
        .map((p) => ({ pair: p.symbol, price: parseFloat(p.price) }))
    })
  }

  override async bookTicker(symbol: string): Promise<BaseReturn<BookTicker>> {
    return this.run('bookTicker', 2, 0, async () => {
      const r = await this.client.publicRequest<{
        bidPrice: string
        askPrice: string
      }>(this.api.bookTicker, { symbol })
      const t = toBookTicker(r.data?.bidPrice, r.data?.askPrice)
      if (!t) throw new AsterError(noBookTicker(symbol).message, -1, 400)
      return t
    })
  }

  async getCandles(
    symbol: string,
    interval: ExchangeIntervals,
    from?: number,
    to?: number,
    count?: number,
  ): Promise<BaseReturn<CandleResponse[]>> {
    // `from`/`to` arrive as query strings at runtime (spec 023 §2.1).
    const fromMs = from == null ? undefined : +from
    const toMs = to == null ? undefined : +to
    const step = intervalMs[interval]
    const toCandles = (rows: unknown[][]): CandleResponse[] =>
      (rows ?? []).map((k) => ({
        open: `${k[1]}`,
        close: `${k[4]}`,
        high: `${k[2]}`,
        low: `${k[3]}`,
        time: +k[0],
        volume: `${k[5]}`,
      }))
    const klineWeight = (limit: number) =>
      limit < 100 ? 1 : limit < 500 ? 2 : limit <= 1000 ? 5 : 10
    if (fromMs && toMs && step > 0 && toMs > fromMs && !count) {
      // A range with no count walks the venue until the window is covered:
      // one call would return the oldest page and say nothing (spec 024).
      return this.run('getCandles', 0, 0, () =>
        pageCandleRange({
          from: fromMs,
          to: toMs,
          step,
          pageSize: ASTER_CANDLE_PAGE_SIZE,
          fetchPage: async (start, end, limit) => {
            await this.checkLimits(
              'getCandles',
              klineWeight(limit),
              0,
              this.getEmptyTimeProfile(),
            )
            const r = await this.client.publicRequest<unknown[][]>(
              this.api.klines,
              { symbol, interval, startTime: start, endTime: end, limit },
            )
            return toCandles(r.data)
          },
        }),
      )
    }
    const limit = Math.min(count || 1000, ASTER_CANDLE_PAGE_SIZE)
    return this.run('getCandles', klineWeight(limit), 0, async () => {
      const r = await this.client.publicRequest<unknown[][]>(this.api.klines, {
        symbol,
        interval,
        startTime: fromMs,
        endTime: toMs,
        limit,
      })
      return toCandles(r.data)
    })
  }

  async getTrades(
    symbol: string,
    fromId?: number,
    startTime?: number,
    endTime?: number,
  ): Promise<BaseReturn<TradeResponse[]>> {
    return this.run('getTrades', 20, 0, async () => {
      const r = await this.client.publicRequest<
        { a: number; p: string; q: string; f: number; l: number; T: number }[]
      >(this.api.aggTrades, {
        symbol,
        fromId,
        startTime,
        endTime,
        limit: 1000,
      })
      return (r.data ?? []).map((t) => ({
        aggId: `${t.a}`,
        symbol,
        price: `${t.p}`,
        quantity: `${t.q}`,
        firstId: t.f,
        lastId: t.l,
        timestamp: t.T,
      }))
    })
  }

  async getFundingRateHistory(
    symbol: string,
    from?: number,
    to?: number,
    limit?: number,
  ): Promise<BaseReturn<FundingRateResponse[]>> {
    return this.run('getFundingRateHistory', 1, 0, async () => {
      const r = await this.client.publicRequest<
        {
          symbol: string
          fundingRate: string
          fundingTime: number
          markPrice?: string
        }[]
      >('/fapi/v3/fundingRate', {
        symbol,
        startTime: from == null ? undefined : +from,
        endTime: to == null ? undefined : +to,
        limit: limit ? Math.min(+limit, 1000) : 1000,
      })
      return (r.data ?? []).map((x) => ({
        symbol: x.symbol,
        fundingRate: parseFloat(x.fundingRate),
        fundingTime: +x.fundingTime,
        ...(x.markPrice && +x.markPrice ? { markPrice: +x.markPrice } : {}),
      }))
    })
  }

  // --- account ------------------------------------------------------------

  private account() {
    return this.client.signedRequest<{
      multiAssetsMargin?: boolean
      availableBalance?: string
      assets: {
        asset: string
        walletBalance: string
        maxWithdrawAmount: string
      }[]
      positions: Record<string, unknown>[]
    }>('GET', '/fapi/v3/account')
  }

  /**
   * Per-asset balance from `GET /fapi/v3/account`, mapped exactly as Binance
   * USDⓈ-M maps `/fapi/v2/account` (same shape): `free` = withdrawable,
   * `locked` = the rest of the wallet balance, so free + locked = wallet.
   * Every margin asset (USDT, USD1, USDC, U, ASTER…) is reported as its own
   * row; with Multi-Assets on, the pooled figure is
   * {@link getMarginAvailableUsd}, never folded in here.
   */
  async getBalance(): Promise<BaseReturn<FreeAsset>> {
    if (!this.futures) return this.errorFutures()
    return this.run('getBalance', 5, 0, async () =>
      ((await this.account()).data.assets ?? []).map((a) =>
        futuresAssetBalance(a),
      ),
    )
  }

  /**
   * Pooled collateral in USD when the account is in Multi-Assets mode (F18:
   * other assets, ASTER included, count as collateral, so `availableBalance`
   * exceeds the USDT wallet); `null` in single-asset mode. Unlike Binance's
   * `/fapi/v2/account`, Aster's account answer does not say which mode it is
   * in, so the mode is read from `/fapi/v3/multiAssetsMargin`.
   */
  override async getMarginAvailableUsd(): Promise<BaseReturn<number | null>> {
    if (!this.futures) {
      return this.returnGood<number | null>(this.getEmptyTimeProfile())(null)
    }
    return this.run('getMarginAvailableUsd', 6, 0, async () => {
      const [account, mode] = await Promise.all([
        this.account(),
        this.client.signedRequest<{ multiAssetsMargin: boolean }>(
          'GET',
          '/fapi/v3/multiAssetsMargin',
        ),
      ])
      return pooledMarginFromBinance({
        ...account.data,
        multiAssetsMargin: mode.data?.multiAssetsMargin,
      })
    })
  }

  async futures_getPositions(
    symbol?: string,
  ): Promise<BaseReturn<PositionInfo[]>> {
    if (!this.futures) return this.errorFutures()
    return this.run('futures_getPositions', 5, 0, async () =>
      ((await this.account()).data.positions ?? [])
        .filter((p) => !symbol || p.symbol === symbol)
        .map(
          (p) =>
            ({
              ...p,
              maxNotional:
                p.maxNotional != null ? `${p.maxNotional}` : undefined,
              notional: p.notional != null ? `${p.notional}` : undefined,
              isolatedWallet:
                p.isolatedWallet != null ? `${p.isolatedWallet}` : '',
              bidNotional:
                p.bidNotional != null ? `${p.bidNotional}` : undefined,
              askNotional:
                p.askNotional != null ? `${p.askNotional}` : undefined,
              initialMargin: `${p.initialMargin}`,
              maintMargin: `${p.maintMargin}`,
              unrealizedProfit: `${p.unrealizedProfit}`,
              positionInitialMargin: `${p.positionInitialMargin}`,
              openOrderInitialMargin: `${p.openOrderInitialMargin}`,
              leverage: `${p.leverage}`,
              entryPrice: `${p.entryPrice}`,
              positionAmt: `${p.positionAmt}`,
            }) as unknown as PositionInfo,
        ),
    )
  }

  async getUserFees(symbol: string): Promise<BaseReturn<UserFee>> {
    if (!this.supported) return this.errorFutures()
    return this.run('getUserFees', 20, 0, async () => {
      const r = await this.client.signedRequest<{
        makerCommissionRate: string
        takerCommissionRate: string
      }>('GET', this.api.commissionRate, { symbol })
      const add = this.builderFee
      return {
        maker: +r.data.makerCommissionRate + add,
        taker: +r.data.takerCommissionRate + add,
        source: 'venue' as const,
      }
    })
  }

  async getAllUserFees(): Promise<BaseReturn<(UserFee & { pair: string })[]>> {
    if (!this.supported) return this.errorFutures()
    const pairs = await this.getAllExchangeInfo()
    if (pairs.status === StatusEnum.notok) return pairs
    if (pairs.data.length === 0) {
      return this.returnBad(pairs.timeProfile)(
        new Error('No trading pairs found'),
      )
    }
    // Aster's fee is per account tier, not per symbol (as on Binance USDⓈ-M):
    // one read covers every pair.
    const probe =
      pairs.data.find((p) => p.pair === 'BTCUSDT')?.pair ?? pairs.data[0].pair
    const fee = await this.getUserFees(probe)
    if (fee.status === StatusEnum.notok) return fee
    return this.returnGood<(UserFee & { pair: string })[]>(fee.timeProfile)(
      pairs.data.map((p) => ({
        pair: p.pair,
        maker: fee.data.maker,
        taker: fee.data.taker,
        source: fee.data.source,
      })),
    )
  }

  /** The builder fee rate of this leg (futures: 0.045 %). */
  protected get builderFeeRate(): number {
    return AsterExchange.FUTURES_BUILDER_FEE
  }

  /** The builder fee our orders carry, 0 when this connection sends none. */
  get builderFee() {
    return this.code ? this.builderFeeRate : 0
  }

  /** Builder params for an order: present iff `code` is set. */
  builderParams(): AsterParams {
    return this.code
      ? {
          builder: this.code,
          feeRate: this.convertNumberToString(this.builderFeeRate),
        }
      : {}
  }

  // --- orders -------------------------------------------------------------

  private async orderTrades(symbol: string, orderId: string | number) {
    await this.checkLimits('userTrades', 5, 0, this.getEmptyTimeProfile())
    const r = await this.client.signedRequest<AsterTrade[]>(
      'GET',
      this.api.userTrades,
      { symbol, orderId },
    )
    return (r.data ?? []).filter((t) => `${t.orderId}` === `${orderId}`)
  }

  /**
   * Attach the fee the venue charged (one `userTrades` read) to an order that
   * has traded. Best effort: if the read fails the order is returned without
   * fee fields, and the caller keeps its estimate — never a 0.
   */
  protected async withFees(order: AsterOrder): Promise<CommonOrder> {
    const common = asterConvertOrder(order)
    if (!(+order.executedQty > 0)) return common
    try {
      const trades = await this.orderTrades(order.symbol, order.orderId)
      return trades.length ? { ...common, ...asterOrderFees(trades) } : common
    } catch (e) {
      Logger.warn(
        `Aster fee read for order ${order.orderId} failed: ${(e as Error)?.message ?? e}`,
      )
      return common
    }
  }

  /** The params an order sends, in wire (= signed) order. */
  orderParams(order: {
    symbol: string
    side: OrderTypes
    quantity: number
    price: number
    newClientOrderId?: string
    type?: OrderTypeT
    reduceOnly?: boolean
    positionSide?: PositionSide
  }): AsterParams {
    const market = order.type === 'MARKET'
    const p: AsterParams = {
      symbol: order.symbol,
      side: order.side,
      type: market ? 'MARKET' : 'LIMIT',
    }
    if (!market) p.timeInForce = 'GTC'
    p.quantity = this.convertNumberToString(order.quantity)
    if (!market) p.price = this.convertNumberToString(order.price)
    if (order.newClientOrderId) p.newClientOrderId = order.newClientOrderId
    if (typeof order.positionSide !== 'undefined') {
      p.positionSide = order.positionSide
    }
    // As on Binance: `reduceOnly` only in one-way mode. In hedge mode Aster
    // refuses it outright (`-1106`, F17).
    if (
      typeof order.reduceOnly !== 'undefined' &&
      order.positionSide === PositionSide.BOTH
    ) {
      p.reduceOnly = `${!!order.reduceOnly}`
    }
    // As Binance usdm: RESULT, so a MARKET order answers FILLED with its
    // average price instead of ACK's NEW (L1 caught this).
    p.newOrderRespType = 'RESULT'
    return { ...p, ...this.builderParams() }
  }

  async openOrder(order: {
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
  }): Promise<BaseReturn<CommonOrder>> {
    if (!this.futures) return this.errorFutures()
    return this.placeOrder(
      this.orderParams(order),
      order.symbol,
      order.newClientOrderId,
    )
  }

  /**
   * Send one placement (`params` already in wire order) with the safety rules
   * every Aster leg shares: an ambiguous answer is looked up by client id
   * before anything is re-sent, `-4015` for a valid-length id is resolved as
   * a duplicate, and only refusals that never reached the book are retried.
   */
  protected async placeOrder(
    params: AsterParams,
    symbol: string,
    id?: string,
  ): Promise<BaseReturn<CommonOrder>> {
    const bad = (tp: TimeProfile, reason: string) =>
      this.returnBad(tp)(new Error(reason)) as BaseReturn<CommonOrder>
    let tp = this.getEmptyTimeProfile()
    for (;;) {
      tp = await this.checkLimits('openOrder', 1, 1, tp)
      if (tp.inQueueStartTime && tp.inQueueEndTime) {
        const diff = tp.inQueueEndTime - tp.inQueueStartTime
        if (diff >= this.timeout) {
          Logger.error(`Aster queue time is too long ${diff / 1000} openOrder`)
          return bad(tp, 'Response timeout')
        }
      }
      tp = this.startProfilerTime(tp, 'exchange')
      try {
        const r = await this.client.signedRequest<AsterOrder>(
          'POST',
          this.api.order,
          params,
        )
        tp = this.endProfilerTime(tp, 'exchange')
        return this.returnGood<CommonOrder>(tp)(await this.withFees(r.data))
      } catch (e) {
        tp = this.endProfilerTime(tp, 'exchange')
        const { err, refusal } = this.classify(e)
        const left = tp.attempts < this.retry
        // `-4015` for an id Aster accepts the length of = the id is taken:
        // most likely by this very order, placed by an earlier attempt whose
        // answer was lost. Hand back the order if the venue shows it; else
        // say "duplicate", which main-app resolves by looking it up.
        if (
          err.code === -4015 &&
          id &&
          id.length <= ASTER_MAX_CLIENT_ID_LENGTH
        ) {
          const look = await this.lookUpPlacement(symbol, id, tp)
          tp = look.tp
          if (look.order) {
            return this.returnGood<CommonOrder>(tp)(look.order)
          }
          // Deliberately NOT the venue's text: "Client order id is not
          // valid" is what main-app reads as a format refusal.
          return bad(tp, `${ASTER_DUPLICATE_CLIENT_ID_REASON} (-4015)`)
        }
        if (refusal.ambiguous) {
          // The order may be on the book. Without an id there is nothing to
          // resolve by: sent once, reported as unknown. With one, ask; resend
          // only on a definite "no such order".
          if (!id) {
            return bad(tp, `${this.exchangeProblems}${refusal.reason}`)
          }
          if (refusal.waitMs) await sleep(refusal.waitMs)
          const look = await this.lookUpPlacement(symbol, id, tp)
          tp = look.tp
          if (look.order) {
            return this.returnGood<CommonOrder>(tp)(look.order)
          }
          if (look.notFound && left) {
            Logger.warn(
              `Aster openOrder ${id}: no answer (${err.venueMessage}) and not on the venue, re-sending`,
            )
            tp.attempts++
            continue
          }
          // Inconclusive lookup, or out of attempts: never guess.
          return bad(tp, `${this.exchangeProblems}${refusal.reason}`)
        }
        // Rejected before it reached the book (nonce, rate limit, clock):
        // re-sending cannot double it.
        if (refusal.retry && left) {
          Logger.warn(
            `Aster openOrder attempt ${tp.attempts} refused (${err.code} ${err.venueMessage}), retrying`,
          )
          if (refusal.waitMs) await sleep(refusal.waitMs)
          tp.attempts++
          continue
        }
        return bad(
          tp,
          refusal.retry
            ? `${this.exchangeProblems}${refusal.reason}`
            : refusal.reason,
        )
      }
    }
  }

  /**
   * Is the order with client id `id` on the venue? `order` when it is,
   * `notFound` only on Aster's definite `-2013 Order does not exist.`;
   * anything else (no answer, 5xx, rate limit) is inconclusive.
   */
  private async lookUpPlacement(
    symbol: string,
    id: string,
    tp: TimeProfile,
  ): Promise<{ order?: CommonOrder; notFound?: boolean; tp: TimeProfile }> {
    tp = await this.checkLimits('openOrder lookup', 1, 0, tp)
    try {
      const r = await this.client.signedRequest<AsterOrder>(
        'GET',
        this.api.order,
        { symbol, origClientOrderId: id },
      )
      return { order: await this.withFees(r.data), tp }
    } catch (e) {
      const { err } = this.classify(e)
      return { notFound: err.code === -2013, tp }
    }
  }

  /**
   * Account fills for `symbol` since `sinceMs` (the 7 days before it), newest
   * first, attributed to their orders' client ids. Same contract and mapping
   * as Binance USDⓈ-M (`binance/accountFills.ts`): the trade rows are the same
   * shape. main-app uses this to price fills it did not place itself (a
   * liquidation, a close made on Aster's site). Fees: `fee` when charged in
   * the quote coin; otherwise `feeCharged` + `feeAsset` as charged (ASTER).
   */
  override async getAccountFills(
    sinceMs?: number,
    symbol?: string,
  ): Promise<BaseReturn<AccountFill[]>> {
    if (!this.supported) return this.errorFutures()
    if (!symbol) {
      return this.returnGood<AccountFill[]>(this.getEmptyTimeProfile())([])
    }
    const window = 7 * 24 * 60 * 60 * 1000
    const limit = 1000
    const maxPages = 5
    const maxOrders = 20
    return this.run('getAccountFills', 5, 0, async () => {
      const trades = new Map<string, AsterTrade>()
      const endTime = sinceMs ? +sinceMs - 1 : undefined
      let startTime = endTime ? endTime - window + 1 : undefined
      for (let page = 0; page < maxPages; page++) {
        if (page > 0) {
          await this.checkLimits(
            'getAccountFills',
            5,
            0,
            this.getEmptyTimeProfile(),
          )
        }
        const rows =
          (
            await this.client.signedRequest<AsterTrade[]>(
              'GET',
              this.api.userTrades,
              {
                symbol,
                limit,
                ...(startTime ? { startTime } : {}),
                ...(endTime ? { endTime } : {}),
              },
            )
          ).data ?? []
        for (const r of rows) trades.set(`${r.id}`, r)
        if (rows.length < limit) break
        const newest = Math.max(...rows.map((r) => +r.time))
        if (!Number.isFinite(newest) || (endTime && newest >= endTime)) break
        startTime = newest + 1
      }
      const newestFirst = [...trades.values()].sort((a, b) => +b.time - +a.time)
      const clientIds = new Map<string, string>()
      for (const t of newestFirst) {
        const orderId = `${t.orderId}`
        if (clientIds.has(orderId)) continue
        if (clientIds.size >= maxOrders) break
        await this.checkLimits(
          'getAccountFills order',
          1,
          0,
          this.getEmptyTimeProfile(),
        )
        let o: AsterOrder | undefined
        try {
          o = (
            await this.client.signedRequest<AsterOrder>('GET', this.api.order, {
              symbol,
              orderId,
            })
          ).data
        } catch (e) {
          if (e instanceof AsterError && e.code === -2013) break
          throw e
        }
        clientIds.set(orderId, `${o?.clientOrderId ?? ''}`)
      }
      const byFill = new Map(newestFirst.map((t) => [`${t.id}`, t]))
      return binanceTradesToAccountFills(newestFirst, clientIds, true).map(
        (f) => {
          if (f.fee !== undefined) return f
          const t = byFill.get(f.fillId)
          const raw = `${t?.commission ?? ''}`
          const v = Math.abs(+raw)
          return raw !== '' && Number.isFinite(v) && t?.commissionAsset
            ? { ...f, feeCharged: `${v}`, feeAsset: `${t.commissionAsset}` }
            : f
        },
      )
    })
  }

  async getOrder({
    symbol,
    newClientOrderId,
  }: {
    symbol: string
    newClientOrderId: string
    since?: number
  }): Promise<BaseReturn<CommonOrder>> {
    if (!this.supported) return this.errorFutures()
    return this.run('getOrder', 1, 0, async () => {
      const r = await this.client.signedRequest<AsterOrder>(
        'GET',
        this.api.order,
        { symbol, origClientOrderId: newClientOrderId },
      )
      return this.withFees(r.data)
    })
  }

  async cancelOrder({
    symbol,
    newClientOrderId,
  }: {
    symbol: string
    newClientOrderId?: string
  }): Promise<BaseReturn<CommonOrder>> {
    if (!this.supported) return this.errorFutures()
    return this.run('cancelOrder', 1, 1, async () => {
      const r = await this.client.signedRequest<AsterOrder>(
        'DELETE',
        this.api.order,
        { symbol, origClientOrderId: newClientOrderId },
      )
      return asterConvertOrder({ ...r.data, avgPrice: '' })
    })
  }

  async cancelOrderByOrderIdAndSymbol(order: {
    symbol: string
    orderId: string
  }): Promise<BaseReturn<CommonOrder>> {
    if (!this.supported) return this.errorFutures()
    return this.run('cancelOrderByOrderId', 1, 1, async () => {
      const r = await this.client.signedRequest<AsterOrder>(
        'DELETE',
        this.api.order,
        // The id goes to the venue verbatim (a string), never through Number.
        { symbol: order.symbol, orderId: `${order.orderId}` },
      )
      return asterConvertOrder({ ...r.data, avgPrice: '' })
    })
  }

  /** Cancel every open order on `symbol`. Not part of `Exchange`; tooling. */
  async cancelAllOpenOrders(symbol: string): Promise<BaseReturn<boolean>> {
    return this.run('cancelAllOpenOrders', 1, 1, async () => {
      await this.client.signedRequest('DELETE', this.api.allOpenOrders, {
        symbol,
      })
      return true
    })
  }

  async getAllOpenOrders(
    symbol: string,
    returnOrders?: false,
  ): Promise<BaseReturn<number>>
  async getAllOpenOrders(
    symbol: string,
    returnOrders: true,
  ): Promise<BaseReturn<CommonOrder[]>>
  async getAllOpenOrders(
    symbol: string,
    returnOrders?: boolean,
  ): Promise<BaseReturn<number> | BaseReturn<CommonOrder[]>> {
    if (!this.supported) return this.errorFutures()
    return this.run<number | CommonOrder[]>(
      'getAllOpenOrders',
      symbol ? 1 : 40,
      0,
      async () => {
        const r = await this.client.signedRequest<AsterOrder[]>(
          'GET',
          this.api.openOrders,
          symbol ? { symbol } : {},
        )
        const list = r.data ?? []
        return returnOrders
          ? list.map((o) => asterConvertOrder(o))
          : list.length
      },
    ) as Promise<BaseReturn<number> | BaseReturn<CommonOrder[]>>
  }

  // --- futures settings ---------------------------------------------------

  async futures_changeLeverage(
    symbol: string,
    leverage: number,
  ): Promise<BaseReturn<number>> {
    if (!this.futures) return this.errorFutures()
    return this.run('futures_changeLeverage', 1, 0, async () => {
      const r = await this.client.signedRequest<{ leverage: number }>(
        'POST',
        '/fapi/v3/leverage',
        { symbol, leverage },
      )
      return +r.data.leverage
    })
  }

  /**
   * `-4168` (isolated refused while Multi-Assets mode is on, F17) comes back
   * as a plain, non-retryable instruction — see `errors.ts`.
   */
  async futures_changeMarginType(
    symbol: string,
    margin: MarginType,
    _leverage: number,
  ): Promise<BaseReturn<MarginType>> {
    if (!this.futures) return this.errorFutures()
    return this.run('futures_changeMarginType', 1, 0, async () => {
      await this.client.signedRequest('POST', '/fapi/v3/marginType', {
        symbol,
        marginType: margin,
      })
      return margin
    })
  }

  async futures_getHedge(_symbol?: string): Promise<BaseReturn<boolean>> {
    if (!this.futures) return this.errorFutures()
    return this.run('futures_getHedge', 30, 0, async () => {
      const r = await this.client.signedRequest<{ dualSidePosition: boolean }>(
        'GET',
        '/fapi/v3/positionSide/dual',
      )
      return !!r.data.dualSidePosition
    })
  }

  async futures_setHedge(value: boolean): Promise<BaseReturn<boolean>> {
    if (!this.futures) return this.errorFutures()
    return this.run('futures_setHedge', 1, 0, async () => {
      const r = await this.client.signedRequest<{ code: number }>(
        'POST',
        '/fapi/v3/positionSide/dual',
        { dualSidePosition: value ? 'true' : 'false' },
      )
      return r.data?.code === 200
    })
  }

  async futures_leverageBracket(): Promise<BaseReturn<LeverageBracket[]>> {
    if (!this.futures) return this.errorFutures()
    return this.run('futures_leverageBracket', 1, 0, async () => {
      const r = await this.client.signedRequest<
        { symbol: string; brackets: { initialLeverage: number }[] }[]
      >('GET', '/fapi/v3/leverageBracket')
      return [r.data]
        .flat()
        .filter((x) => x && isAsciiSymbol(x.symbol))
        .map((x) => ({
          symbol: x.symbol,
          leverage: x.brackets?.[0]?.initialLeverage,
          step: 1,
          min: 1,
        }))
    })
  }

  // --- identity / builder -------------------------------------------------

  async getUid(): Promise<BaseReturn<string | number>> {
    return this.notSupported()
  }

  /**
   * Does this wallet's builder approval cover our fee? True when `builder`
   * (our builder address; defaults to `code`) is listed by `GET
   * /fapi/v3/builder` with `maxFeeRate ≥` our fee. Not exact equality as on
   * Hyperliquid: a user may approve a higher cap than we charge.
   */
  async getAffiliate(builder: string | number): Promise<BaseReturn<boolean>> {
    const ours = `${builder || this.code || ''}`.toLowerCase()
    if (!ours) {
      return this.returnGood<boolean>(this.getEmptyTimeProfile())(false)
    }
    return this.run('getAffiliate', 5, 0, async () => {
      const r = await this.client.signedRequest<
        { builderAddress: string; maxFeeRate: number | string }[]
      >('GET', this.api.builder)
      return asterApprovalCoversFee(r.data, ours, this.builderFeeRate)
    })
  }

  async getRebateOverview(
    _timestamp: number,
  ): Promise<BaseReturn<RebateOverview>> {
    return this.notSupported()
  }

  async getRebateRecords(
    _timestamp: number,
    _startTime?: number,
    _endTime?: number,
  ): Promise<BaseReturn<RebateRecord[]>> {
    return this.notSupported()
  }

  /**
   * The agents approved on this wallet (`GET /fapi/v3/agent`), normalised:
   * `expired` as a ms number, flags as booleans.
   */
  override async getAgents(): Promise<BaseReturn<ExchangeAgent[]>> {
    return this.run('getAgents', 5, 0, async () => {
      const r = await this.agentClient.signedRequest<Record<string, unknown>[]>(
        'GET',
        '/fapi/v3/agent',
      )
      return (Array.isArray(r.data) ? r.data : []).map(asterAgentRow)
    })
  }

  /**
   * Every wallet that approved this builder, from the builder's own
   * `GET /fapi/v3/builder/approvedUserList` (key = builder wallet, secret =
   * the builder's read-only agent). Every page, until `hasMore` is false. A
   * page that fails, or a page that does not say whether more follow, fails
   * the whole call: a partial list would read as "these users revoked".
   */
  override async getBuilderApprovedUsers(): Promise<
    BaseReturn<BuilderApprovedUser[]>
  > {
    const out: BuilderApprovedUser[] = []
    let last: BaseReturn<AsterApprovedUserPage> | undefined
    for (let page = 1; page <= ASTER_APPROVED_USERS_MAX_PAGES; page++) {
      last = await this.run('getBuilderApprovedUsers', 5, 0, async () => {
        const r = await this.client.signedRequest<AsterApprovedUserPage>(
          'GET',
          '/fapi/v3/builder/approvedUserList',
          { page, limit: ASTER_APPROVED_USERS_PAGE_SIZE },
        )
        const body = r.data
        if (
          !body ||
          !Array.isArray(body.rows) ||
          typeof body.hasMore !== 'boolean'
        ) {
          throw new AsterError(
            `Aster approvedUserList page ${page}: unexpected answer`,
            -1,
            200,
          )
        }
        return body
      })
      if (last.status !== StatusEnum.ok) {
        return last as unknown as BaseReturn<BuilderApprovedUser[]>
      }
      for (const row of last.data.rows) {
        const user = `${row?.userAddress ?? ''}`
        const fee = Number(row?.maxFeeRate)
        if (isAsterAddress(user) && Number.isFinite(fee)) {
          out.push({ userAddress: user, maxFeeRate: fee })
        }
      }
      if (!last.data.hasMore) {
        return this.returnGood<BuilderApprovedUser[]>(last.timeProfile)(out)
      }
    }
    return this.returnBad(last?.timeProfile ?? this.getEmptyTimeProfile())(
      new Error(
        `Aster approvedUserList: more than ${ASTER_APPROVED_USERS_MAX_PAGES} pages`,
      ),
    ) as BaseReturn<BuilderApprovedUser[]>
  }

  /**
   * What this agent may do, from the agent list the venue keeps for the
   * wallet: `canWithdraw` and the IP whitelist are stated outright.
   */
  override async getKeyPermissions(): Promise<KeyPermissions> {
    if (!this.client.canSign || !isAsterAddress(this.key)) {
      return unknownPermissions('Aster credentials are not usable')
    }
    const agents = await this.getAgents()
    if (agents.status !== StatusEnum.ok) {
      return unknownPermissions(`Aster agent list failed: ${agents.reason}`)
    }
    const me = agents.data.find(
      (a) =>
        `${a.agentAddress}`.toLowerCase() === this.client.signer.toLowerCase(),
    )
    if (!me) {
      return unknownPermissions(
        'This API wallet is not in the Aster agent list',
      )
    }
    const ips = `${me.ipWhitelist ?? ''}`
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    return {
      withdraw: me.canWithdraw ? 'yes' : 'no',
      transfer: 'unknown',
      ipRestricted: ips.length ? 'yes' : 'no',
      ...(ips.length ? { ips } : {}),
      detail: `agent ${me.agentName}: read=${me.canRead} perp=${me.canPerpTrade} spot=${me.canSpotTrade} withdraw=${me.canWithdraw} expires=${new Date(me.expired).toISOString()}`,
      checkedAt: Date.now(),
    }
  }
}

/** Pure form of {@link AsterExchange.getAffiliate}'s decision. */
/** One `GET /fapi/v3/agent` row, normalised. */
export const asterAgentRow = (a: Record<string, unknown>): ExchangeAgent => ({
  agentAddress: `${a?.agentAddress ?? ''}`,
  agentName: `${a?.agentName ?? ''}`,
  expired: Number(a?.expired),
  ipWhitelist: `${a?.ipWhitelist ?? ''}`,
  canRead: a?.canRead === true,
  canSpotTrade: a?.canSpotTrade === true,
  canPerpTrade: a?.canPerpTrade === true,
  canWithdraw: a?.canWithdraw === true,
})

/** One page of `GET /fapi/v3/builder/approvedUserList`. */
type AsterApprovedUserPage = {
  rows: { userAddress?: string; maxFeeRate?: number | string }[]
  hasMore: boolean
}

/** Aster's largest page for approvedUserList. */
export const ASTER_APPROVED_USERS_PAGE_SIZE = 1000
/** 1M approvals; past this the answer is not trusted. */
export const ASTER_APPROVED_USERS_MAX_PAGES = 1000

export const asterApprovalCoversFee = (
  approvals: { builderAddress: string; maxFeeRate: number | string }[],
  builder: string,
  fee = ASTER_FUTURES_BUILDER_FEE,
): boolean =>
  (approvals ?? []).some(
    (a) =>
      `${a?.builderAddress ?? ''}`.toLowerCase() === builder.toLowerCase() &&
      // compare in 1e-8 units so 0.00045 vs "0.00045" is never a float miss
      Math.round(+a.maxFeeRate * 1e8) >= Math.round(fee * 1e8),
  )

export default AsterExchange
