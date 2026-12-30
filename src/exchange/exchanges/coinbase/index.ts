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
  CoinbaseKeysType,
  maxTime,
  TimeProfile,
  RebateOverview,
  RebateRecord,
  KeyPermissions,
} from '../../types'
import {
  parseCoinbaseKeyPermissions,
  unknownPermissions,
} from '../../helpers/keyPermissions'
import {
  Coinbase,
  Order,
  OrderStatus,
  Pagination,
  NewOrder,
  OrderSide,
  OrderConfiguration,
  CandleGranularity,
  CandleGranularityNumbers,
  OrderType,
  LimitOrderGTC,
  MarketOrder,
  Product,
  ProductAPI,
  PriceBook,
  Candle,
  PaginatedData,
  Account,
  CancelOrderResponse,
  CoinbaseFees,
  CreateOrderResponse,
  CurrentApiKeyPermissions,
  OrderListQueryParam,
} from 'coinbase-advanced-node'
import limitHelper from './limit'
import { unstatedOrderFields, unreadableOrderPayload } from './orderPayload'
import { MONTH_STEP_MS } from '../../helpers/candleMonth'
import { normalizeSidedOrderFee } from '../../helpers/orderFee'
import {
  readMergedCandles,
  unsupportedInterval,
} from '../../helpers/mergedCandles'
import { Logger } from '@nestjs/common'
import { sleep } from '../../../utils/sleepUtils'
import { AxiosError } from 'axios'
import { safeStringify } from '../../../utils/redact'

/**
 * Normalise whatever the Coinbase SDK threw into an Error safe to surface.
 *
 * Two hazards. The SDK staples the *request* onto its errors and a signed
 * Coinbase request carries live credentials, so nothing here may be
 * interpolated raw — object payloads go through `safeStringify`. And the
 * message now reaches a user-facing string in main-app, not just a log line,
 * so it is capped rather than allowed to carry a whole response body.
 */
const coinbaseAuthError = (e: unknown): Error => {
  const err = e as
    | { message?: unknown; body?: unknown; response?: { data?: unknown } }
    | undefined
  const body = err?.body ?? err?.response?.data
  const parts: string[] = []
  if (typeof err?.message === 'string' && err.message) {
    parts.push(err.message)
  }
  if (body !== undefined) {
    parts.push(typeof body === 'string' ? body : safeStringify(body))
  }
  const message = parts.join(' ').trim() || safeStringify(e)
  return new Error(message.length > 300 ? `${message.slice(0, 300)}…` : message)
}

/**
 * Coinbase occasionally answers `GET /accounts` with a 2xx body that carries
 * no account list (an empty object, or an error payload sent with a 200).
 * Iterating it threw a bare `balances.data is not iterable` TypeError, which
 * no retry rule recognised and which reached the user verbatim. Name the
 * condition instead, listing only the reply's top-level KEY NAMES — never its
 * values, which may carry request or credential material.
 */
const COINBASE_NO_ACCOUNTS = 'Coinbase balance response has no accounts'
const coinbaseNoAccountsError = (reply: unknown): Error => {
  const shape =
    reply === null || reply === undefined
      ? `${reply}`
      : typeof reply === 'object'
        ? `keys: ${Object.keys(reply).join(',').slice(0, 200) || 'none'}`
        : typeof reply
  return new Error(`${COINBASE_NO_ACCOUNTS} (reply ${shape})`)
}

/**
 * Rows per page when listing orders.
 *
 * This has to be sent explicitly: `coinbase-advanced-node`'s `getOrders`
 * substitutes `limit = 25` whenever the caller omits one, so an unpaginated
 * caller silently gets 25 orders and no indication that there were more. 250
 * is the page size `getBalance` already uses against Coinbase in this file.
 */
const ORDER_PAGE_SIZE = 250

/**
 * Hard ceiling on pages walked in one listing call (= 5 000 orders).
 *
 * A venue that keeps saying `has_next` — through a bug or a bad cursor — must
 * not be able to hold this method open indefinitely.
 */
const MAX_ORDER_PAGES = 20

/**
 * `getOrders` forwards its whole query object into the request's query string,
 * so `cursor` does reach Coinbase; the SDK's published `OrderListQueryParam`
 * simply never declared the field. Naming the widening once, here, keeps the
 * cast off the call site.
 */
type OrderPageQuery = OrderListQueryParam & { cursor?: string }

/** `getProducts` asks for 999 products a page; the pages are asked the same. */
const PRODUCT_PAGE_SIZE = 999

/** Ceiling on pages in one product listing. Today's list fits on one. */
const MAX_PRODUCT_PAGES = 20

/** The parts of a product page the SDK's `getProducts` drops. */
type ProductPage = {
  products?: Product[]
  pagination?: { has_next?: boolean; next_cursor?: string }
}

class CoinbaseError extends Error {}

/**
 * Coinbase serves `FOUR_HOUR`, but the SDK's enum predates it. The SDK sizes
 * its pages from `CandleGranularityNumbers`, so the length is registered there
 * too; without it every 4h page would have a `NaN` span.
 */
const FOUR_HOUR = 'FOUR_HOUR' as CandleGranularity
;(CandleGranularityNumbers as unknown as Record<string, number>)[FOUR_HOUR] =
  4 * 60 * 60

const intervalLength: Record<ExchangeIntervals, number> = {
  [ExchangeIntervals.oneM]: 60 * 1000,
  [ExchangeIntervals.threeM]: 3 * 60 * 1000,
  [ExchangeIntervals.fiveM]: 5 * 60 * 1000,
  [ExchangeIntervals.fifteenM]: 15 * 60 * 1000,
  [ExchangeIntervals.thirtyM]: 30 * 60 * 1000,
  [ExchangeIntervals.oneH]: 60 * 60 * 1000,
  [ExchangeIntervals.twoH]: 2 * 60 * 60 * 1000,
  [ExchangeIntervals.fourH]: 4 * 60 * 60 * 1000,
  [ExchangeIntervals.sixH]: 6 * 60 * 60 * 1000,
  [ExchangeIntervals.eightH]: 8 * 60 * 60 * 1000,
  [ExchangeIntervals.twelveH]: 12 * 60 * 60 * 1000,
  [ExchangeIntervals.oneD]: 24 * 60 * 60 * 1000,
  [ExchangeIntervals.threeD]: 3 * 24 * 60 * 60 * 1000,
  [ExchangeIntervals.oneW]: 7 * 24 * 60 * 60 * 1000,
  [ExchangeIntervals.oneMonth]: MONTH_STEP_MS,
}

/** The widths Coinbase serves itself. */
const granularities: Partial<Record<ExchangeIntervals, CandleGranularity>> = {
  [ExchangeIntervals.oneM]: CandleGranularity.ONE_MINUTE,
  [ExchangeIntervals.fiveM]: CandleGranularity.FIVE_MINUTE,
  [ExchangeIntervals.fifteenM]: CandleGranularity.FIFTEEN_MINUTE,
  [ExchangeIntervals.thirtyM]: CandleGranularity.THIRTY_MINUTE,
  [ExchangeIntervals.oneH]: CandleGranularity.ONE_HOUR,
  [ExchangeIntervals.twoH]: CandleGranularity.TWO_HOUR,
  [ExchangeIntervals.fourH]: FOUR_HOUR,
  [ExchangeIntervals.sixH]: CandleGranularity.SIX_HOUR,
  [ExchangeIntervals.oneD]: CandleGranularity.ONE_DAY,
}

/** The widths it does not, and the one each is merged from (spec 069). */
const mergedFrom: Partial<Record<ExchangeIntervals, ExchangeIntervals>> = {
  [ExchangeIntervals.threeM]: ExchangeIntervals.oneM,
  [ExchangeIntervals.eightH]: ExchangeIntervals.fourH,
  [ExchangeIntervals.twelveH]: ExchangeIntervals.sixH,
  [ExchangeIntervals.threeD]: ExchangeIntervals.oneD,
  [ExchangeIntervals.oneW]: ExchangeIntervals.oneD,
  [ExchangeIntervals.oneMonth]: ExchangeIntervals.oneD,
}

/** Most candles one call returns. */
const CANDLE_PAGE_SIZE = 300

type CoinbaseErrorResponse = {
  error: string
  code?: number
  message: string
  details?: {
    type_url: string
    value: string
  }
}

type FullExchangeInfo = ExchangeInfo & {
  pair: string
}

class CoinbaseExchange extends AbstractExchange implements Exchange {
  /** Coinbase client */
  private client: Coinbase
  /** Retry count. Default 10 */
  private retry: number
  /** Array of error codes, after which retry attempt is executed */
  private retryErrors: string[]
  /** Error code that might mean account ip 30 minutes ban */
  private ipBlockError: string

  private futures?: Futures

  private useDefault = false

  constructor(
    futures: Futures,
    key: string,
    secret: string,
    _passphrase?: string,
    _environment?: 'live' | 'sandbox',
    keysType?: CoinbaseKeysType,
    _okxSource?: string,
    _code?: string,
    _bybitHost?: string,
    _subaccount?: boolean,
  ) {
    super({ key, secret })
    const options =
      keysType === CoinbaseKeysType.legacy
        ? {
            apiKey: this.key ?? '',
            apiSecret: this.secret ?? '',
          }
        : {
            cloudApiKeyName: this.key ?? '',
            cloudApiSecret: this.secret ?? '',
          }
    this.client = new Coinbase(options)
    this.retry = 10
    this.retryErrors = ['504', '429', '500', '503', '502', '520', '521', '522']
    this.ipBlockError = '403'
    this.futures = futures === Futures.null ? this.futures : futures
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

  get usdm() {
    return this.futures === Futures.usdm
  }

  get coinm() {
    return this.futures === Futures.coinm
  }

  async getUid(): Promise<BaseReturn<string | number>> {
    return this.returnGood<string | number>(this.getEmptyTimeProfile())(-1)
  }
  async getAffiliate(_uid: string | number): Promise<BaseReturn<boolean>> {
    return this.returnGood<boolean>(this.getEmptyTimeProfile())(false)
  }

  private getClientWithDefaultKeys() {
    if (!this.key || !this.secret) {
      this.key = process.env.COINBASEKEY
      this.secret = process.env.COINBASESECRET
      this.useDefault = true
      this.client = new Coinbase({
        cloudApiKeyName: this.key,
        cloudApiSecret: this.secret,
      })
    }
  }

  private errorFutures(timeProfile: TimeProfile) {
    return this.returnBad(timeProfile)(new Error('Futures type missed'))
  }

  async futures_changeLeverage(): Promise<BaseReturn<number>> {
    return this.errorFutures(this.getEmptyTimeProfile())
  }

  async futures_getBalance() {
    return this.errorFutures(this.getEmptyTimeProfile())
  }

  async futures_openOrder() {
    return this.errorFutures(this.getEmptyTimeProfile())
  }

  async futures_getOrder() {
    return this.errorFutures(this.getEmptyTimeProfile())
  }

  async futures_cancelOrder() {
    return this.errorFutures(this.getEmptyTimeProfile())
  }

  async futures_cancelOrderByOrderIdAndSymbol() {
    return this.errorFutures(this.getEmptyTimeProfile())
  }

  async futures_latestPrice() {
    return this.errorFutures(this.getEmptyTimeProfile())
  }

  async futures_getExchangeInfo() {
    return this.errorFutures(this.getEmptyTimeProfile())
  }

  async futures_getAllExchangeInfo() {
    return this.errorFutures(this.getEmptyTimeProfile())
  }

  async futures_getAllOpenOrders() {
    return this.errorFutures(this.getEmptyTimeProfile())
  }

  async futures_getUserFees() {
    return this.errorFutures(this.getEmptyTimeProfile())
  }

  async futures_getAllUserFees() {
    return this.errorFutures(this.getEmptyTimeProfile())
  }

  async futures_getPositions(): Promise<BaseReturn<PositionInfo[]>> {
    return this.errorFutures(this.getEmptyTimeProfile())
  }

  async futures_getCandles() {
    return this.errorFutures(this.getEmptyTimeProfile())
  }

  async futures_getAllPrices() {
    return this.errorFutures(this.getEmptyTimeProfile())
  }

  async futures_changeMarginType(): Promise<BaseReturn<MarginType>> {
    return this.errorFutures(this.getEmptyTimeProfile())
  }

  async futures_getHedge(): Promise<BaseReturn<boolean>> {
    return this.errorFutures(this.getEmptyTimeProfile())
  }

  async futures_setHedge(): Promise<BaseReturn<boolean>> {
    return this.errorFutures(this.getEmptyTimeProfile())
  }

  async futures_leverageBracket(): Promise<BaseReturn<LeverageBracket[]>> {
    return this.errorFutures(this.getEmptyTimeProfile())
  }

  private async callWithTimeout<T>(fn: () => Promise<T>): Promise<T> {
    return await new Promise<T>((resolve, reject) => {
      setTimeout(() => {
        reject(new Error(`Internal timeout ${maxTime}ms exceeded`))
      }, maxTime)
      fn().then(resolve).catch(reject)
    })
  }

  /**
   * GET /api/v3/brokerage/key_permissions → { can_view, can_trade,
   * can_transfer }. Only Cloud/CDP keys implement it; legacy keys error out and
   * fall through to `unknown`.
   */
  override async getKeyPermissions(): Promise<KeyPermissions> {
    return this.callWithTimeout<CurrentApiKeyPermissions>(() =>
      this.client.rest.user.getApiKeyPermissions(),
    )
      .then(
        (res) =>
          parseCoinbaseKeyPermissions(res) ??
          unknownPermissions('Unrecognised Coinbase key_permissions response'),
      )
      .catch((e) =>
        unknownPermissions(
          `Coinbase key_permissions failed: ${e?.message ?? e}`,
        ),
      )
  }

  async getApiPermission(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<boolean>> {
    timeProfile =
      (await this.checkLimits('private', timeProfile)) || timeProfile

    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.callWithTimeout<PaginatedData<Account>>(() =>
      this.client.rest.account.listAccounts(),
    )
      .then((account) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (!Array.isArray(account?.data)) {
          throw coinbaseNoAccountsError(account)
        }
        if (account.data.length) {
          return this.returnGood<boolean>(timeProfile)(true)
        }
        // Authenticated, but the key can see no portfolios. A real answer, and
        // distinct from the rejection below.
        return this.returnGood<boolean>(timeProfile)(false)
      })
      .catch((e: unknown) => {
        // This used to be `.catch(() => returnGood(false))`, which reported
        // every failure as a SUCCESSFUL "no permission" and threw the cause
        // away. Coinbase is the only venue whose verification told main-app
        // literally nothing — `{"status":"OK","data":false,"reason":null}` —
        // for a wrong key type, a bad signature, an IP block and a revoked key
        // alike. It was the single largest verification-failure bucket in prod
        // (75 of 370 over 2026-08-04..28, one user retrying 19 times) and the
        // only one that could not be diagnosed downstream, because the
        // evidence was destroyed here.
        //
        // The verdict is unchanged — a rejection is still "cannot use this
        // key" — so no caller's decision moves; only the reason survives.
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.returnBad(timeProfile)(coinbaseAuthError(e))
      })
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

  /** Cancel order
   * @param {object} order Order info
   * @param count
   * @param {string} order.symbol pair
   * @param {string} order.newClientOrderId order id
   * @return {Promise<BaseReturn<CommonOrder>>} Order data
   */
  async cancelOrder(
    order: {
      symbol: string
      newClientOrderId: string
    },
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<CommonOrder>> {
    timeProfile =
      (await this.checkLimits('private', timeProfile)) || timeProfile
    const { newClientOrderId } = order
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.callWithTimeout<CancelOrderResponse>(() =>
      this.client.rest.order.cancelOrder(newClientOrderId),
    )
      .then(async (res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (res.success) {
          await this.checkLimits('private', timeProfile)
          const order = await this.callWithTimeout<Order>(() =>
            this.client.rest.order.getOrder(newClientOrderId),
          )
          if (!order) {
            return this.returnBad(timeProfile)(
              new Error('Coinbase order not found after cancel.'),
            )
          }
          return this.returnGood<CommonOrder>(timeProfile)(
            await this.convertOrder(order, newClientOrderId),
          )
        }
        return this.handleCoinbaseErrors(
          this.cancelOrder,
          order,
          this.endProfilerTime(timeProfile, 'exchange'),
        )(new CoinbaseError(res.failure_reason))
      })
      .catch(
        this.handleCoinbaseErrors(
          this.cancelOrder,
          order,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async cancelOrderByOrderIdAndSymbol({
    symbol,
    orderId,
  }: {
    symbol: string
    orderId: string
  }): Promise<BaseReturn<CommonOrder>> {
    return this.cancelOrder({ symbol, newClientOrderId: orderId })
  }

  /**
   * Every product Coinbase lists, or a throw. A list known to be cut must not
   * pass for the whole one: callers read a product's absence as its removal.
   *
   * The SDK's `getProducts` returns one page without its pagination, so the
   * pages are read through the SDK's own signed HTTP client. Spec 075.
   */
  private async listAllProducts(
    timeProfile: TimeProfile,
  ): Promise<{ products: Product[]; timeProfile: TimeProfile }> {
    const http = (
      this.client.rest.product as unknown as {
        apiClient: {
          get: (
            url: string,
            config: { params: { limit: number; cursor?: string } },
          ) => Promise<{ data: ProductPage }>
        }
      }
    ).apiClient
    const products = new Map<string, Product>()
    const requested = new Set<string>()
    let cursor: string | undefined
    for (let page = 1; page <= MAX_PRODUCT_PAGES; page++) {
      if (cursor) {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        timeProfile =
          (await this.checkLimits('private', timeProfile)) || timeProfile
        timeProfile = this.startProfilerTime(timeProfile, 'exchange')
      }
      const { data } = await this.callWithTimeout(() =>
        http.get(ProductAPI.URL.PRODUCTS, {
          params: { limit: PRODUCT_PAGE_SIZE, ...(cursor ? { cursor } : {}) },
        }),
      )
      if (!Array.isArray(data?.products)) {
        throw new CoinbaseError(`Product list page ${page} has no products`)
      }
      for (const product of data.products) {
        products.set(product.product_id, product)
      }
      if (!data.pagination?.has_next) {
        return { products: [...products.values()], timeProfile }
      }
      const next = data.pagination.next_cursor
      if (!next || requested.has(next) || !data.products.length) {
        throw new CoinbaseError(
          `Product list stopped at page ${page} with more to read`,
        )
      }
      requested.add(next)
      cursor = next
    }
    throw new CoinbaseError(
      `Product list did not end within ${MAX_PRODUCT_PAGES} pages`,
    )
  }

  /** Get exchange info for all pairs
   * @return {Promise<BaseReturn<FullExchangeInfo[]>>} Exchange info about all pair
   */
  async getAllExchangeInfo(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<FullExchangeInfo[]>> {
    timeProfile =
      (await this.checkLimits('private', timeProfile)) || timeProfile
    this.getClientWithDefaultKeys()
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.listAllProducts(timeProfile)
      .then(async (res) => {
        timeProfile = this.endProfilerTime(res.timeProfile, 'exchange')
        return this.returnGood<FullExchangeInfo[]>(timeProfile)(
          res.products.map((r) => ({
            pair: r.product_id,
            baseAsset: {
              name: r.base_currency_id,
              minAmount: parseFloat(r.base_min_size),
              maxAmount: parseFloat(r.base_max_size),
              step: parseFloat(r.base_increment),
              maxMarketAmount: parseFloat(r.base_max_size),
            },
            quoteAsset: {
              name: r.quote_currency_id,
              minAmount: parseFloat(r.quote_min_size),
            },
            maxOrders: 500,
            //@ts-ignore
            priceAssetPrecision: this.getPricePrecision(r.price_increment),
          })),
        )
      })
      .catch(
        this.handleCoinbaseErrors(
          this.getAllExchangeInfo,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /** Get all open orders for given pair
   * @param {string} symbol symbol to look for
   * @param {boolean} [returnOrders] return orders or orders count. Default = false
   * @return {Promise<BaseReturn<CommonOrder[]>> | Promise<BaseReturn<number>>} Array of opened orders or orders count if returnOrders set to true
   */
  async getAllOpenOrders(
    symbol?: string,
    returnOrders?: false,
  ): Promise<BaseReturn<number>>
  async getAllOpenOrders(
    symbol?: string,
    returnOrders?: true,
  ): Promise<BaseReturn<CommonOrder[]>>
  async getAllOpenOrders(
    symbol?: string,
    returnOrders?: boolean,
    timeProfile = this.getEmptyTimeProfile(),
  ) {
    timeProfile =
      (await this.checkLimits('private', timeProfile)) || timeProfile
    const input: OrderPageQuery = {
      product_id: symbol,
      order_status: [OrderStatus.OPEN],
      limit: ORDER_PAGE_SIZE,
    }
    if (!symbol) {
      delete input.product_id
    }
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.callWithTimeout<PaginatedData<Order>>(() =>
      this.client.rest.order.getOrders(input),
    )
      .then(async (orders) => {
        // Coinbase returns open orders one page at a time. Follow
        // `has_next`/`cursor` to the end, the way `getBalance` does below —
        // otherwise an account with more resting orders than one page reports
        // only its first page, with no error to say so. Keyed by order id so a
        // cursor that fails to advance cannot double-count a page.
        const byId = new Map<string, Order>()
        for (const o of orders.data) {
          byId.set(o.order_id, o)
        }
        let pagination = orders.pagination
        const requested = new Set<string>()
        let pages = 1
        while (
          pagination?.has_next &&
          pagination.cursor &&
          !requested.has(pagination.cursor) &&
          pages < MAX_ORDER_PAGES
        ) {
          const cursor = pagination.cursor
          requested.add(cursor)
          pages++
          timeProfile = this.endProfilerTime(timeProfile, 'exchange')
          timeProfile =
            (await this.checkLimits('private', timeProfile)) || timeProfile
          timeProfile = this.startProfilerTime(timeProfile, 'exchange')
          const pageQuery: OrderPageQuery = { ...input, cursor }
          const page = await this.callWithTimeout<PaginatedData<Order>>(() =>
            this.client.rest.order.getOrders(pageQuery),
          )
          if (!page.data.length) {
            break
          }
          for (const o of page.data) {
            byId.set(o.order_id, o)
          }
          pagination = page.pagination
        }
        const allOrders = [...byId.values()]
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        const convertedOrders: CommonOrder[] = []
        if (returnOrders) {
          for (const o of allOrders) {
            const data = await this.convertOrder(o)
            convertedOrders.push(data)
          }
          return this.returnGood<CommonOrder[]>(timeProfile)(convertedOrders)
        }
        return this.returnGood<number>(timeProfile)(allOrders.length)
      })
      .catch(
        this.handleCoinbaseErrors<BaseReturn<CommonOrder[] | number>>(
          this.getAllOpenOrders,
          symbol,
          returnOrders,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /** Get user fee for all pairs
   * @return {Promise<BaseReturn<(UserFee & {pair: string})[]>>} maker and taker fee all pairs
   */
  async getAllUserFees(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<(UserFee & { pair: string })[]>> {
    const allPairs = await this.getAllExchangeInfo()
    if (allPairs.status === StatusEnum.notok) {
      return allPairs
    }
    timeProfile =
      (await this.checkLimits('private', timeProfile)) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.callWithTimeout<CoinbaseFees>(() =>
      this.client.rest.fee.getCurrentFees(),
    )
      .then((fee) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.returnGood<(UserFee & { pair: string })[]>(timeProfile)(
          allPairs.data.map((p) => ({
            pair: p.pair,
            maker: parseFloat(fee.fee_tier.maker_fee_rate),
            taker: parseFloat(fee.fee_tier.taker_fee_rate),
          })),
        )
      })
      .catch(
        this.handleCoinbaseErrors(
          this.getAllUserFees,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /** Bybit get balance
   * get user account info from bybit and look for necessary balances
   *
   * @returns {Promise<BaseReturn<FreeAsset>>}
   */
  async getBalance(
    pagination?: Pagination,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<FreeAsset>> {
    timeProfile =
      (await this.checkLimits('private', timeProfile)) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.callWithTimeout<PaginatedData<Account>>(() =>
      this.client.rest.account.listAccounts(pagination),
    )
      .then(async (balances) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (!Array.isArray(balances?.data)) {
          throw coinbaseNoAccountsError(balances)
        }
        const fullBalances: FreeAsset = []
        for (const b of balances.data) {
          fullBalances.push({
            asset: b.currency,
            free: parseFloat(b.available_balance.value),
            locked: parseFloat(b.hold.value),
          })
        }
        if (balances.pagination.has_next) {
          const fullResult = await this.getBalance(
            {
              cursor: balances.pagination.cursor,
              limit: 250,
            },
            timeProfile,
          )
          if (fullResult.status === StatusEnum.ok) {
            fullBalances.push(...fullResult.data)
          } else {
            return fullResult
          }
        }
        return this.returnGood<FreeAsset>(timeProfile)(fullBalances)
      })
      .catch(
        this.handleCoinbaseErrors(
          this.getBalance,
          pagination,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /** Get exchange info for given pair
   * @param {string} symbol symbol to look for
   * @param count
   * @return {Promise<BaseReturn<ExchangeInfo>>} Exchange info about pair
   */

  async getExchangeInfo(symbol: string): Promise<BaseReturn<ExchangeInfo>> {
    const all = await this.getAllExchangeInfo()
    if (all.status === StatusEnum.notok) {
      return all
    }
    return this.returnGood<ExchangeInfo>(all.timeProfile)(
      all.data.find((s) => s.pair === symbol),
    )
  }

  async getOrder(
    data: {
      symbol: string
      newClientOrderId: string
    },
    wait = true,
    waitCount = 1,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<CommonOrder>> {
    timeProfile =
      (await this.checkLimits('private', timeProfile)) || timeProfile
    const { newClientOrderId } = data
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.callWithTimeout<Order>(() =>
      this.client.rest.order.getOrder(newClientOrderId),
    )
      .then(async (res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (!res) {
          if (wait) {
            Logger.log(
              `Order ${data.newClientOrderId} not found at ${data.symbol}. Wait 5s. ${waitCount}`,
            )
            await sleep(5000)
            return await this.getOrder(data, waitCount <= 5, waitCount + 1)
          } else {
            return this.returnBad(timeProfile)(
              new Error('Coinbase order not found after execution.'),
            )
          }
        }
        return this.returnGood<CommonOrder>(timeProfile)(
          await this.convertOrder(res, newClientOrderId),
        )
      })
      .catch(
        this.handleCoinbaseErrors(
          this.getOrder,
          data,
          wait,
          waitCount,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /** Get user fee for given pair
   * @param {string} _symbol symbol to look for
   * @return {Promise<BaseReturn<UserFee>>} maker and taker fee for given symbol
   */
  async getUserFees(
    symbol: string,
  ): Promise<BaseReturn<UserFee & { pair: string }>> {
    const all = await this.getAllUserFees()
    if (all.status === StatusEnum.notok) {
      return all
    }
    return this.returnGood<UserFee & { pair: string }>(all.timeProfile)(
      all.data.find((a) => a.pair === symbol) ?? {
        pair: symbol,
        maker: 0.006,
        taker: 0.008,
      },
    )
  }

  /** Get the latest price for a given pair
   * @param {string} symbol symbol to look for
   * @param count
   * @returns {Promise<BaseReturn<number>>} latest price
   */
  async latestPrice(
    symbol: string,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<number>> {
    timeProfile =
      (await this.checkLimits('private', timeProfile)) || timeProfile
    this.getClientWithDefaultKeys()
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.callWithTimeout<Product>(() =>
      this.client.rest.product.getProduct(symbol),
    )
      .then((price) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.returnGood<number>(timeProfile)(parseFloat(price.price))
      })
      .catch(
        this.handleCoinbaseErrors(
          this.latestPrice,
          symbol,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /** Best bid / best ask for a pair from the best_bid_ask endpoint */
  async bookTicker(
    symbol: string,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<BookTicker>> {
    timeProfile =
      (await this.checkLimits('private', timeProfile)) || timeProfile
    this.getClientWithDefaultKeys()
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.callWithTimeout<PriceBook[]>(() =>
      this.client.rest.product.getBestAsksAndBids([symbol]),
    )
      .then((books) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        const row = (books ?? []).find((b) => b?.product_id === symbol)
        const book = toBookTicker(row?.bids?.[0]?.price, row?.asks?.[0]?.price)
        if (!book) {
          return this.returnBad(timeProfile)(noBookTicker(symbol))
        }
        return this.returnGood<BookTicker>(timeProfile)(book)
      })
      .catch(
        this.handleCoinbaseErrors(
          this.bookTicker,
          symbol,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /** Open order function
   * @param {object} order Order data
   * @param count
   * @param {string} order.symbol pair
   * @param {OrderTypes} order.side BUY or SELL
   * @param {number} order.quantity quantity
   * @param {number} order.price limit price
   * @param {string} order.newClientOrderId order id, optional
   * @param {LIMIT | MARKET} order.type order type
   * @return {Promise<BaseReturn<CommonOrder>>}
   */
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
    },
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<CommonOrder>> {
    timeProfile =
      (await this.checkLimits('private', timeProfile)) || timeProfile
    const { symbol, side, quantity, price, newClientOrderId, type } = order
    const orderConfiguration: OrderConfiguration =
      type === 'LIMIT'
        ? {
            limit_limit_gtc: {
              base_size: `${quantity}`,
              limit_price: `${price}`,
              post_only: false,
            },
          }
        : {
            market_market_ioc:
              side === 'SELL'
                ? { base_size: `${quantity}` }
                : { quote_size: `${quantity}` },
          }
    const request: NewOrder = {
      product_id: symbol,
      side: side === 'BUY' ? OrderSide.BUY : OrderSide.SELL,
      order_configuration: orderConfiguration,
      client_order_id: newClientOrderId || '',
    }
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.callWithTimeout<CreateOrderResponse>(() =>
      this.client.rest.order.placeOrder(request),
    )
      .then(async (res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (type === 'MARKET') {
          await sleep(1000)
        }
        if (res.success && res.success_response) {
          return await this.getOrder({
            symbol,
            newClientOrderId: res.success_response.order_id,
          })
        }
        if (res.error_response) {
          return this.returnBad(timeProfile)(
            new CoinbaseError(
              `${res.error_response.error}: ${res.error_response.message}, ${res.error_response.error_details}`,
            ),
          )
        }
        return this.handleCoinbaseErrors(
          this.openOrder,
          order,
          this.endProfilerTime(timeProfile, 'exchange'),
        )(new CoinbaseError('No order response'))
      })
      .catch(async (e) => {
        if (e?.response?.success && e?.response?.success_response?.order_id) {
          Logger.warn(
            `Catch error, but order was created: ${e?.response?.success_response?.order_id}`,
          )
          return await this.getOrder({
            symbol,
            newClientOrderId: e?.response?.success_response?.order_id,
          })
        }
        return this.handleCoinbaseErrors(
          this.openOrder,
          order,
          this.endProfilerTime(timeProfile, 'exchange'),
        )(e)
      })
  }

  async getCandles(
    symbol: string,
    interval: ExchangeIntervals,
    from?: number,
    to?: number,
    countData?: number,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<CandleResponse[]>> {
    const unsupported = unsupportedInterval(
      'Coinbase',
      interval,
      intervalLength,
    )
    if (unsupported) {
      return this.returnBad(timeProfile)(unsupported)
    }
    if (from && to) {
      const tick = intervalLength[interval]
      const length = Math.floor((+to - +from) / tick)
      if (length > 300) {
        const newTo = +from + 300 * tick
        if (!isNaN(newTo) && isFinite(newTo)) {
          to = newTo
        }
      }
    }
    const base = mergedFrom[interval]
    if (base) {
      return readMergedCandles({
        from,
        to,
        maxBars: from ? undefined : CANDLE_PAGE_SIZE,
        step: intervalLength[interval],
        baseStep: intervalLength[base],
        pageSize: CANDLE_PAGE_SIZE,
        timeProfile,
        read: (start, end, profile) =>
          this.getCandles(symbol, base, start, end, undefined, profile),
        done: (candles, profile) =>
          this.returnGood<CandleResponse[]>(profile)(candles),
      })
    }
    // Coinbase refuses a start in the future, and the SDK makes one when it
    // splits a window that ends after now (spec 081).
    const now = Date.now()
    if (from && +from > now) {
      return this.returnGood<CandleResponse[]>(timeProfile)([])
    }
    timeProfile =
      (await this.checkLimits('private', timeProfile)) || timeProfile
    this.getClientWithDefaultKeys()
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.callWithTimeout<Candle[]>(() =>
      this.client.rest.product.getCandles(symbol, {
        start: from ? Math.floor(from / 1000) : 0,
        end: Math.ceil(Math.min(to ? +to : now, now) / 1000),
        granularity: granularities[interval],
      }),
    )
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.returnGood<CandleResponse[]>(timeProfile)(
          res.map((k) => ({
            open: `${k.open}`,
            close: `${k.close}`,
            high: `${k.high}`,
            low: `${k.low}`,
            time: k.openTimeInMillis,
            volume: `${k.volume}`,
          })),
        )
      })
      .catch(
        this.handleCoinbaseErrors(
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

  /**
   * Get all prices
   */
  async getAllPrices(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<AllPricesResponse[]>> {
    timeProfile =
      (await this.checkLimits('private', timeProfile)) || timeProfile
    this.getClientWithDefaultKeys()
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.callWithTimeout<Product[]>(() =>
      this.client.rest.product.getProducts(),
    )
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.returnGood<AllPricesResponse[]>(timeProfile)(
          res.map((k) => ({
            pair: k.product_id,
            price: parseFloat(k.price),
          })),
        )
      })
      .catch(
        this.handleCoinbaseErrors(
          this.getAllPrices,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /**
   * Convert Bybit order to Common order
   *
   * @param {BybitOrderStatus} order to convert
   * @param {boolean} needFills is needed to query fills
   * @returns {Promise<CommonOrder>} Common order result
   */
  private async convertOrder(
    order?: Order,
    askedFor?: string,
  ): Promise<CommonOrder> {
    // Spec `008`. Everything below substitutes a default for whatever the
    // payload omits — `order_type` becomes `MARKET`, `side` becomes `BUY`, a
    // missing `created_time` becomes `new Date(undefined)` — and the caller
    // wraps the result in `returnGood`. So a payload that says `FILLED` and
    // nothing else came back as a confident, fully formed FILLED MARKET BUY
    // order, and the bot engine persisted that stamp over live order rows of
    // every kind, including take-profits that had been placed SELL LIMIT.
    //
    // `status: OK` means "here is the venue's answer" (`BaseReturn`, the
    // platform's most load-bearing contract) and no consumer has a second
    // source to check it against. A payload that does not say what the order
    // IS is not an answer about it — refuse, and let the caller's reconcile
    // ask again, which is what it is built to do.
    const unstated = unstatedOrderFields(order)
    if (unstated.length) {
      throw new CoinbaseError(
        unreadableOrderPayload(
          askedFor ?? order?.order_id ?? 'order',
          unstated,
        ),
      )
    }
    const orderStatus = (): OrderStatusType => {
      const { status, completion_percentage } = order
      if ([OrderStatus.OPEN, OrderStatus.PENDING].includes(status)) {
        if (+completion_percentage > 0) {
          return 'PARTIALLY_FILLED'
        }
        return 'NEW'
      }
      if ([OrderStatus.FILLED].includes(status)) {
        return 'FILLED'
      }
      return 'CANCELED'
    }
    const orderType = (type: OrderType): OrderTypeT => {
      if (type === OrderType.LIMIT) {
        return 'LIMIT'
      }
      if (type === OrderType.MARKET) {
        return 'MARKET'
      }
      return 'MARKET'
    }
    const limitPrice = (order.order_configuration as LimitOrderGTC)
      ?.limit_limit_gtc?.limit_price
    const price =
      order.order_type === OrderType.MARKET
        ? order.average_filled_price
          ? `${+order.average_filled_price}`
          : '0'
        : order.average_filled_price && +order.average_filled_price
          ? +order.average_filled_price !== +limitPrice
            ? order.average_filled_price
            : limitPrice
          : limitPrice
    // Coinbase Advanced Trade reports the fee it charged on the order itself
    // as `total_fees`. There is no fee-currency field because there is nothing
    // to disambiguate: Coinbase settles every trading fee in the product's
    // QUOTE currency, so the side is stated directly rather than recovered by
    // splitting `product_id`.
    return {
      ...normalizeSidedOrderFee(order.total_fees, 'quote', 'charge-positive'),
      symbol: order.product_id,
      orderId: order.order_id,
      clientOrderId: order.client_order_id,
      transactTime: +new Date(order.created_time),
      //@ts-ignore
      updateTime: order.last_fill_time
        ? //@ts-ignore
          +new Date(order.last_fill_time)
        : +new Date(order.created_time),
      price,
      origQty:
        order.order_type === OrderType.MARKET
          ? order.side === OrderSide.BUY
            ? (order.order_configuration as MarketOrder).market_market_ioc
                .base_size
            : `${
                +(order.order_configuration as MarketOrder).market_market_ioc
                  .quote_size / +price
              }`
          : (order.order_configuration as LimitOrderGTC)?.limit_limit_gtc
              ?.base_size,
      executedQty: order.filled_size,
      cummulativeQuoteQty: order.filled_value,
      status: orderStatus(),
      type: orderType(order.order_type),
      side: order.side === OrderSide.SELL ? 'SELL' : 'BUY',
      fills: [],
    }
  }

  /**
   * Handle errors from Coinbase API<br/>
   *
   * If error code is in {@link BybitExchange#retryErrors} and attempt is less than {@link BybitExchange#retry} - retry action
   */
  private handleCoinbaseErrors<T>(
    cb: (...args: any[]) => Promise<T>,
    ...args: any[]
  ) {
    return async (e: CoinbaseErrorResponse | Error | AxiosError) => {
      const tls =
        'Client network socket disconnected before secure TLS connection was established'.toLowerCase()
      const timeProfile: TimeProfile = args[args.length - 1]
      const message = `${
        (typeof (e as AxiosError)?.response?.data === 'string'
          ? (e as AxiosError)?.response?.data
          : //@ts-ignore
            (e as AxiosError)?.response?.data?.error_details ||
            //@ts-ignore
            (e as AxiosError)?.response?.data?.message) ||
        (e as CoinbaseErrorResponse).message ||
        (e as AxiosError)?.message ||
        (e as Error)?.message
      }`.replace(/[\n\r]/g, '')
      const code = `${
        (e as CoinbaseErrorResponse).code || (e as AxiosError)?.response?.status
      }`
      const tooManyErrors = 'Too many errors'
      const tooManyVisits = 'Too many visits'
      const gatewayTimeout = 'Gateway Time-out'
      const socketHangUp = 'socket hang up'
      const internalSystemError = 'Internal System Error'
      const serverTimeout = 'Server Timeout'
      const possibleIpBlock = 'possible ip block'
      const timedOut = 'ETIMEDOUT'
      const connReset = 'ECONNRESET'
      const eai = 'EAI_AGAIN'
      const getAddrInfo = 'getaddrinfo'
      const fetchFailed = 'fetch failed'
      const timeout30 = 'timeout of 300000ms exceeded'
      const unauthorized = 'Unauthorized'
      const scopes = !this.useDefault ? '' : 'Missing required scopes'
      const siwc = !this.useDefault
        ? ''
        : 'Requests to the SIWC API with Cloud API keys are not supported'
      const internalTimeout = 'Internal timeout'
      const serviceUnavailabe = 'The service is unavailable'
      const something = 'Something went wrong'
      const html = '<html>'
      const goSg = 'go/sg'
      const unknown = 'UNKNOWN_FAILURE_REASON'
      // Coinbase occasionally answers /candles with a 2xx body that has no
      // `candles` array (empty object, or an error payload sent with 200). The
      // SDK spreads it unguarded (coinbase-advanced-node ProductAPI.getCandles,
      // start+end branch) and throws a TypeError instead of an API error, so
      // without this entry the failure is unclassified and never retried.
      const malformedCandles = 'candles is not iterable'
      // Same failure shape on `GET /accounts` (see `coinbaseNoAccountsError`).
      // Retried briefly, then reported: a reply that stays empty is not
      // worth the full ladder on a balance read (cf. the Unauthorized cap).
      const noAccounts = COINBASE_NO_ACCOUNTS
      const reasons = [
        internalSystemError,
        serverTimeout,
        fetchFailed,
        getAddrInfo,
        socketHangUp,
        tooManyVisits,
        tooManyErrors,
        possibleIpBlock,
        timedOut,
        connReset,
        eai,
        gatewayTimeout,
        timeout30,
        tls,
        scopes,
        siwc,
        internalTimeout,
        serviceUnavailabe,
        unauthorized,
        something,
        html,
        goSg,
        unknown,
        malformedCandles,
        noAccounts,
      ]
      const isError = (text: string, reason: string) =>
        !!reason && text.toLowerCase().indexOf(reason.toLowerCase()) !== -1
      if (
        this.retryErrors.includes(`${code}`) ||
        reasons.some((r) => isError(message, r))
      ) {
        const retrunBad = () =>
          this.returnBad(timeProfile)(
            new Error(
              `${isError(message, unauthorized) ? '' : this.exchangeProblems}${
                isError(message, html) ? 'Firewall error' : message
              }`,
            ),
          )
        if (timeProfile.attempts < this.retry) {
          if (isError(message, internalTimeout)) {
            if (timeProfile.attempts < 2) {
              const time = 10000 + (timeProfile.attempts - 1) * 1000
              Logger.log(`Coinbase internal timeout ${timeProfile.attempts}`)
              await sleep(time)
            } else {
              return retrunBad()
            }
          }
          if (isError(message, tooManyVisits)) {
            const time = 10000 + (timeProfile.attempts - 1) * 1000
            Logger.log(
              `Coinbase Too many visits wait ${time}s ${timeProfile.attempts}`,
            )
            await sleep(time)
          }
          if (isError(message, tooManyErrors)) {
            const time = 10000 + (timeProfile.attempts - 1) * 1000
            Logger.log(
              `Coinbase Too many errors wait ${time}s ${timeProfile.attempts}`,
            )
            await sleep(time)
          }
          if (isError(message, unknown)) {
            const time = 1000 + (timeProfile.attempts - 1) * 1000
            Logger.log(
              `Coinbase UNKNOWN_FAILURE_REASON wait ${time}s ${timeProfile.attempts}`,
            )
            await sleep(time)
          }
          if (isError(message, html)) {
            const time = 10000 + (timeProfile.attempts - 1) * 1000
            Logger.log(
              `Coinbase Firewall error wait ${time}s ${timeProfile.attempts}`,
            )
            await sleep(time)
          }
          if (isError(message, malformedCandles)) {
            const time = 2000 + (timeProfile.attempts - 1) * 1000
            Logger.log(
              `Coinbase malformed candles response wait ${time}s ${timeProfile.attempts}`,
            )
            await sleep(time)
          }
          if (isError(message, noAccounts)) {
            if (timeProfile.attempts >= 3) {
              return retrunBad()
            }
            const time = 2000 + (timeProfile.attempts - 1) * 1000
            Logger.log(
              `Coinbase empty accounts response wait ${time}s ${timeProfile.attempts}`,
            )
            await sleep(time)
          }
          if (isError(message, goSg) && message.startsWith(goSg)) {
            const time = 10000 + (timeProfile.attempts - 1) * 1000
            Logger.log(
              `Coinbase Go/SG error wait ${time}s ${timeProfile.attempts}`,
            )
            await sleep(time)
          }
          if (isError(message, something)) {
            const time = 2000 + (timeProfile.attempts - 1) * 1000
            Logger.log(
              `Coinbase ${something} wait ${time}s ${timeProfile.attempts}`,
            )
            await sleep(time)
          }
          if (isError(message, scopes)) {
            const time = 2000
            Logger.log(
              `Coinbase Missing scopes wait ${time}s ${timeProfile.attempts}`,
            )
            await sleep(time)
          }
          if (isError(message, siwc)) {
            const time = 2000
            Logger.log(`Coinbase SIWC wait ${time}s ${timeProfile.attempts}`)
            await sleep(time)
          }
          if (isError(message, unauthorized)) {
            // A 401 is the venue's VERDICT ON THE CREDENTIALS, not a blip:
            // revoked / expired / wrong-key-type keys cannot become valid by
            // asking again, which is why `retrunBad()` above already reports
            // Unauthorized as the user's problem rather than ours. Running the
            // full `this.retry = 10` ladder at a flat 2s therefore bought
            // nothing and cost ~18s of pure sleep per call — that is the whole
            // of the `updateBalance` portfolio-refresh resolver's 19.4s band on
            // prod (issue #385): one dead Coinbase connection, one ladder.
            // Keep a SINGLE re-try to absorb a genuine auth-service blip (same
            // shape as `internalTimeout` above), then report.
            if (timeProfile.attempts >= 2) {
              return retrunBad()
            }
            const time = 2000
            Logger.log(
              `Coinbase Unauthorized wait ${time}s ${timeProfile.attempts}`,
            )
            await sleep(time)
          }
          if (isError(message, serviceUnavailabe)) {
            const time = 5000
            Logger.log(
              `Coinbase Service unavailable wait ${time}s ${timeProfile.attempts}`,
            )
            await sleep(time)
          }
          if (isError(message, gatewayTimeout)) {
            Logger.log(
              `Coinbase Gateway Time-out wait 5s ${timeProfile.attempts}`,
            )
            await sleep(5000)
          }
          if (isError(message, socketHangUp)) {
            const time = 2000 + (timeProfile.attempts - 1) * 1000
            Logger.log(
              `Coinbase socket hang up wait ${time}s ${timeProfile.attempts}`,
            )
            await sleep(time)
          }
          if (isError(message, internalSystemError)) {
            Logger.log(
              `Coinbase Internal System Error wait 10s ${timeProfile.attempts}`,
            )
            await sleep(10000)
          }
          if (isError(message, serverTimeout)) {
            Logger.log(
              `Coinbase Server Timeout wait 10s ${timeProfile.attempts}`,
            )
            await sleep(10000)
          }
          if (isError(message, possibleIpBlock)) {
            Logger.log(
              `Coinbase Possible ip block wait 10s ${timeProfile.attempts}`,
            )
            await sleep(10000)
          }
          if (isError(message, timedOut)) {
            Logger.log(`Coinbase Timeout wait 10s ${timeProfile.attempts}`)
            await sleep(10000)
          }
          if (isError(message, connReset)) {
            Logger.log(
              `Coinbase Connection reset wait 10s ${timeProfile.attempts}`,
            )
            await sleep(10000)
          }
          if (isError(message, eai)) {
            Logger.log(`Coinbase EAI_AGAIN wait 10s ${timeProfile.attempts}`)
            await sleep(10000)
          }
          if (isError(message, getAddrInfo)) {
            Logger.log(`Coinbase getaddrinfo wait 2s ${timeProfile.attempts}`)
            await sleep(2000)
          }
          if (isError(message, tls)) {
            Logger.log(
              `Coinbase Timeout wait 10s tls error ${timeProfile.attempts}`,
            )
            await sleep(10000)
          }
          if (isError(message, fetchFailed)) {
            Logger.log(
              `Coinbase Fetch failed wait 10s error ${timeProfile.attempts}`,
            )
            await sleep(10000)
          }
          if (isError(message, timeout30)) {
            Logger.log(
              `Coinbase Timeout 30s wait 10s error ${timeProfile.attempts}`,
            )
            await sleep(10000)
          }
          timeProfile.attempts++
          args.splice(args.length - 1, 1, timeProfile)
          const newResult = await cb.bind(this)(...args)
          return newResult as T
        } else {
          return retrunBad()
        }
      } else {
        return this.returnBad(timeProfile)(new Error(message))
      }
    }
  }

  /**
   * Check info from binance provider about limits and set them to {@link BybitExchange#info}
   * If limits exceeded - call {@link BybitExchange} function to wait to reset limits
   */
  protected async checkLimits(
    request: 'private' | 'public',
    timeProfile?: TimeProfile,
  ): Promise<TimeProfile | void> {
    if (timeProfile) {
      timeProfile = this.startProfilerTime(timeProfile, 'queue')
    }
    let limit = 0
    if (request === 'public') {
      limit = limitHelper.publicMethod()
    } else {
      limit = limitHelper.publicMethod()
    }
    if (limit > 0) {
      Logger.warn(
        `Coinbase request must sleep for ${limit / 1000}s. Method: ${request}`,
      )
      await sleep(limit)
      await this.checkLimits(request)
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
    _symbol: string,
    _from?: number,
    _to?: number,
    _limit?: number,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<FundingRateResponse[]>> {
    // Coinbase futures are not supported — no funding rates.
    return this.returnGood<FundingRateResponse[]>(timeProfile)([])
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

export default CoinbaseExchange
