import type {
  AccountFill,
  AllPricesResponse,
  BaseReturn,
  BatchOpenOrder,
  BatchOpenResult,
  CandleResponse,
  FundingRateResponse,
  CommonOrder,
  ExchangeInfo,
  FreeAsset,
  RawBalanceRow,
  AccountLogEntry,
  VenueAccount,
  OrderTypes,
  OrderTypeT,
  ReturnBad,
  ReturnGood,
  UserFee,
  ExchangeLimitUsage,
  MarginType,
  PositionSide,
  LeverageBracket,
  TradeResponse,
  TimeProfile,
  RebateRecord,
  RebateOverview,
  ReferralStatus,
  TraderSummary,
  KeyPermissions,
  ExchangeAgent,
  BuilderApprovedUser,
} from './types'
import { ExchangeIntervals, StatusEnum, PositionInfo } from './types'

/** Top of the order book: best bid and best ask prices. */
export type BookTicker = { bid: number; ask: number }
import { convertNumberToString } from '../utils/math'
import { unknownPermissions } from './helpers/keyPermissions'

export interface Exchange {
  returnGood<T>(
    timeProfile: TimeProfile,
    usage: ExchangeLimitUsage,
  ): (r: T) => ReturnGood<T>

  returnBad(
    timeProfile: TimeProfile,
    usage: ExchangeLimitUsage,
  ): (e: Error) => ReturnBad

  getBalance(): Promise<BaseReturn<FreeAsset>>

  getMarginAvailableUsd(): Promise<BaseReturn<number | null>>

  getRawBalance(): Promise<BaseReturn<RawBalanceRow[]>>

  getAccountLog(
    beforeMs?: number,
    count?: number,
  ): Promise<BaseReturn<AccountLogEntry[]>>

  getVenueAccount(
    symbol?: string,
    side?: string,
  ): Promise<BaseReturn<VenueAccount>>

  getSharedWallet(): Promise<BaseReturn<boolean | null>>

  getAccountFills(
    sinceMs?: number,
    symbol?: string,
  ): Promise<BaseReturn<AccountFill[]>>

  getAgents(): Promise<BaseReturn<ExchangeAgent[]>>

  getBuilderApprovedUsers(): Promise<BaseReturn<BuilderApprovedUser[]>>

  openOrder(order: {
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
  }): Promise<BaseReturn<CommonOrder>>

  getOrder({
    symbol,
    newClientOrderId,
  }: {
    symbol: string
    newClientOrderId: string
    /** When the caller tried to place the order (epoch ms). Optional hint. */
    since?: number
  }): Promise<BaseReturn<CommonOrder>>

  /**
   * Resolve several orders in one venue call. OPTIONAL — a venue that has no
   * multi-id lookup declines, and the caller keeps its per-order loop. See the
   * base implementation for why declining rather than looping is the default.
   */
  getOrdersBatch?({
    symbol,
    newClientOrderIds,
  }: {
    symbol: string
    newClientOrderIds: string[]
  }): Promise<BaseReturn<CommonOrder[]>>

  /**
   * Cancel several orders in one venue call. OPTIONAL — a venue with no bulk
   * cancel declines and the caller keeps its per-order loop. Answers only the
   * orders this call OBSERVED as cancelled; see the base implementation.
   */
  cancelOrdersBatch?({
    symbol,
    newClientOrderIds,
  }: {
    symbol: string
    newClientOrderIds: string[]
  }): Promise<BaseReturn<CommonOrder[]>>

  /**
   * Place several orders in one venue call. OPTIONAL — a venue with no bulk
   * placement declines and the caller keeps its per-order loop. A decline sends
   * NOTHING; see the base implementation.
   */
  openOrdersBatch?({
    symbol,
    orders,
  }: {
    symbol: string
    orders: BatchOpenOrder[]
  }): Promise<BaseReturn<BatchOpenResult[]>>

  cancelOrder({
    symbol,
    newClientOrderId,
  }: {
    symbol: string
    newClientOrderId?: string
  }): Promise<BaseReturn<CommonOrder>>

  latestPrice(symbol: string): Promise<BaseReturn<number>>

  bookTicker(symbol: string): Promise<BaseReturn<BookTicker>>

  getExchangeInfo(symbol: string): Promise<BaseReturn<ExchangeInfo>>

  getAllExchangeInfo(): Promise<BaseReturn<(ExchangeInfo & { pair: string })[]>>

  getAllOpenOrders(
    symbol: string,
    returnOrders?: false,
  ): Promise<BaseReturn<number>>

  getAllOpenOrders(
    symbol: string,
    returnOrders: true,
  ): Promise<BaseReturn<CommonOrder[]>>

  getAllOpenOrders(
    symbol: string,
    returnOrders: boolean,
  ): Promise<BaseReturn<number> | BaseReturn<CommonOrder[]>>

  getAllOpenOrdersFull(
    symbol: string,
    returnOrders: boolean,
  ): Promise<BaseReturn<number> | BaseReturn<CommonOrder[]>>

  getUserFees(symbol: string): Promise<BaseReturn<UserFee>>

  getAllUserFees(): Promise<BaseReturn<(UserFee & { pair: string })[]>>

  getCandles(
    symbol: string,
    interval: ExchangeIntervals,
    from?: number,
    to?: number,
    count?: number,
  ): Promise<BaseReturn<CandleResponse[]>>

  getTrades(
    symbol: string,
    fromId?: number,
    startTime?: number,
    endTime?: number,
  ): Promise<BaseReturn<TradeResponse[]>>

  getFundingRateHistory(
    symbol: string,
    from?: number,
    to?: number,
    limit?: number,
  ): Promise<BaseReturn<FundingRateResponse[]>>

  getAllPrices(): Promise<BaseReturn<AllPricesResponse[]>>

  futures_changeLeverage(
    symbols: string,
    leverage: number,
    side?: PositionSide,
  ): Promise<BaseReturn<number>>

  futures_changeMarginType(
    symbol: string,
    margin: MarginType,
    leverage: number,
  ): Promise<BaseReturn<MarginType>>

  futures_getHedge(_symbol?: string): Promise<BaseReturn<boolean>>

  futures_setHedge(value: boolean): Promise<BaseReturn<boolean>>

  futures_leverageBracket(): Promise<BaseReturn<LeverageBracket[]>>

  futures_getPositions(symbol?: string): Promise<BaseReturn<PositionInfo[]>>

  futures_getPositionsFull(symbol?: string): Promise<BaseReturn<PositionInfo[]>>

  getUid(): Promise<BaseReturn<string | number>>

  getAffiliate(uid: string | number): Promise<BaseReturn<boolean>>

  getRebateRecords(
    timestamp: number,
    startTime?: number,
    endTime?: number,
  ): Promise<BaseReturn<RebateRecord[]>>

  getRebateOverview(timestamp: number): Promise<BaseReturn<RebateOverview>>

  getReferralStatus(): Promise<BaseReturn<ReferralStatus>>

  setReferralCustomerId(customerId: string): Promise<BaseReturn<boolean>>

  getTraderSummary(
    startTime?: number,
    endTime?: number,
    customerId?: string,
  ): Promise<BaseReturn<TraderSummary[]>>
}

/** Abstract class for exchange. Every supported exchange must extends this class */
abstract class AbsctractExchange implements Exchange {
  public timeout = 5 * 60 * 1000
  public key?: string
  public secret?: string
  public passphrase?: string
  public subaccount?: boolean
  public environment?: string
  public exchangeProblems = 'Exchange connector | '
  /** Constructor method
   * @param {string} key api key
   * @param {string} secret api secret
   * @param passphrase
   * @param environment
   */
  constructor(input: {
    key?: string
    secret?: string
    passphrase?: string
    environment?: 'live' | 'sandbox'
    subaccount?: boolean
  }) {
    this.key = input?.key
    this.secret = input?.secret
    this.passphrase = input?.passphrase
    this.environment = input?.environment
    this.subaccount = input?.subaccount
  }

  /** Convert number to string for qty and price */
  convertNumberToString(number: number) {
    return convertNumberToString(number)
  }

  /**
   * Resolve several orders in one venue call. Declines by default: only a venue
   * with a genuine multi-id lookup overrides it.
   *
   * Deliberately NOT a loop over {@link Exchange#getOrder}. A loop here would
   * cost the caller exactly what its own loop costs, minus nothing, while
   * pinning every one of those calls to the single connector instance that
   * received the batch — on a venue whose rate-limit budget is per instance
   * (Binance) that is strictly worse than letting the balancer spread them.
   * Declining keeps every venue that has no batch lookup byte-for-byte on the
   * path it uses today, and leaves the caller's per-order fallback as the only
   * behaviour that ever runs for them.
   */
  async getOrdersBatch(_data: {
    symbol: string
    newClientOrderIds: string[]
  }): Promise<BaseReturn<CommonOrder[]>> {
    return {
      status: StatusEnum.notok as StatusEnum.notok,
      data: null,
      reason: 'Batch order lookup not supported for this exchange',
      usage: [],
      timeProfile: this.getEmptyTimeProfile(),
    }
  }

  /**
   * Cancel several orders in one venue call. Declines by default, for the same
   * reason {@link getOrdersBatch} does: a loop here would cost the caller
   * exactly what its own loop costs while pinning every one of those cancels to
   * the single connector instance that received the batch.
   *
   * The decline matters more here than it does for a lookup. A caller reads
   * this answer as "these orders, and only these, are cancelled"; anything
   * absent it cancels itself. So a venue that cannot bulk-cancel must say so
   * rather than half-answer, and its orders stay on the per-order path that
   * cancels them today — which is also the path that owns the fill/cancel race
   * and the unknown-order ladder.
   */
  async cancelOrdersBatch(_data: {
    symbol: string
    newClientOrderIds: string[]
  }): Promise<BaseReturn<CommonOrder[]>> {
    return {
      status: StatusEnum.notok as StatusEnum.notok,
      data: null,
      reason: 'Batch order cancel not supported for this exchange',
      usage: [],
      timeProfile: this.getEmptyTimeProfile(),
    }
  }

  /**
   * Place several orders in one venue call. Declines by default, and a decline
   * sends NOTHING to the venue.
   *
   * Deliberately NOT a loop over {@link Exchange#openOrder} — and here that is
   * not only about cost. A loop that fails halfway has placed some of the
   * orders and not the others, and the answer this returns cannot express that
   * as anything the caller can act on safely; its recovery for an unanswered
   * order is to place it again. Declining leaves placement entirely on the
   * caller's own per-order path, which already knows what it has sent.
   */
  async openOrdersBatch(_data: {
    symbol: string
    orders: BatchOpenOrder[]
  }): Promise<BaseReturn<BatchOpenResult[]>> {
    return {
      status: StatusEnum.notok as StatusEnum.notok,
      data: null,
      reason: 'Batch order placement not supported for this exchange',
      usage: [],
      timeProfile: this.getEmptyTimeProfile(),
    }
  }

  /** Function to handle and format success result */
  returnGood<T>(timeProfile: TimeProfile, usage: ExchangeLimitUsage) {
    return (r: T) => ({
      status: StatusEnum.ok as StatusEnum.ok,
      data: r,
      reason: null,
      usage,
      timeProfile,
    })
  }

  /** Function to handle and format error result */
  returnBad(timeProfile: TimeProfile, usage: ExchangeLimitUsage) {
    return (e: Error) => ({
      status: StatusEnum.notok as StatusEnum.notok,
      reason: e.message,
      data: null,
      usage,
      timeProfile,
    })
  }

  getEmptyTimeProfile(): TimeProfile {
    return {
      attempts: 1,
      incomingTime: +new Date(),
      outcomingTime: 0,
      inQueueStartTime: 0,
      inQueueEndTime: 0,
      exchangeRequestStartTime: 0,
      exchangeRequestEndTime: 0,
    }
  }

  startProfilerTime(
    profiler: TimeProfile,
    type: 'exchange' | 'queue',
  ): TimeProfile {
    if (type === 'exchange') {
      if (
        profiler.exchangeRequestStartTime &&
        profiler.exchangeRequestEndTime
      ) {
        profiler.exchangeRequestStartTime =
          +new Date() -
          (profiler.exchangeRequestEndTime - profiler.exchangeRequestStartTime)
      } else {
        profiler.exchangeRequestStartTime = +new Date()
      }
    }
    if (type === 'queue') {
      if (profiler.inQueueStartTime && profiler.inQueueEndTime) {
        profiler.inQueueStartTime =
          +new Date() - (profiler.inQueueEndTime - profiler.inQueueStartTime)
      } else {
        profiler.inQueueStartTime = +new Date()
      }
    }
    return profiler
  }

  endProfilerTime(
    profiler: TimeProfile,
    type: 'exchange' | 'queue',
  ): TimeProfile {
    if (type === 'exchange') {
      profiler.exchangeRequestEndTime = +new Date()
    }
    if (type === 'queue') {
      profiler.inQueueEndTime = +new Date()
    }
    return profiler
  }

  /** Count price precision */
  getPricePrecision(price: string) {
    let use = price
    // if price exp fromat, 1e-7
    if (price.indexOf('e-') !== -1) {
      use = Number(price).toFixed(parseFloat(price.split('e-')[1]))
    }
    // if price have no 1, 0.00025
    if (use.indexOf('1') === -1) {
      const dec = use.replace('0.', '')
      const numbers = dec.replace(/0/g, '')
      const place = dec.indexOf(numbers)
      if (place <= 1) {
        return place
      }
      //0.0000025
      use = `0.${'0'.repeat(place - 1)}1`
    }
    return use.indexOf('1') === 0 ? 0 : use.replace('0.', '').indexOf('1') + 1
  }

  /**
   * Get Balance abstract function
   *
   * @returns {Promise<BaseReturn>} {asset: string; free: number; locked: number }[] balances array
   */
  abstract getBalance(): Promise<BaseReturn<FreeAsset>>

  /**
   * Margin available to open new positions, in USD, for venues that pool every
   * collateral currency into ONE cross-margin account (Kraken Futures' flex /
   * `multiCollateralMarginAccount`). On such an account the tradeable resource
   * is the pooled collateral value, not any single asset's quantity: a wallet
   * funded only in EUR can still open a USD-quoted perpetual, because the venue
   * margins it off the EUR collateral.
   *
   * This is deliberately NOT folded into {@link getBalance}. That list is also
   * what the portfolio sums, so publishing the pooled USD figure there
   * alongside the per-currency holdings would count the same money twice
   * (EUR 1000 AND USD 1153). Keeping it on its own channel lets balances stay
   * the account's composition while order sizing asks the separate question
   * "how much can I actually commit right now".
   *
   * `null` means "not a pooled-collateral account" — the default for every
   * venue where the quote-asset balance is already the right answer. Callers
   * must treat `null` as "no opinion" and fall back to the quote balance.
   */
  async getMarginAvailableUsd(): Promise<BaseReturn<number | null>> {
    return this.returnGood<number | null>(this.getEmptyTimeProfile(), [])(null)
  }

  /**
   * The account's balance rows as the venue reported them, BEFORE they are
   * reduced to free/locked — a read-only diagnostic, not a sizing input. Only
   * Kraken spot answers (its `BalanceEx` carries a credit line that free/locked
   * cannot show). Every other venue answers NOTOK with a reason, never throws.
   */
  async getRawBalance(): Promise<BaseReturn<RawBalanceRow[]>> {
    return this.returnBad(
      this.getEmptyTimeProfile(),
      [],
    )(new Error('Raw balance is not available for this exchange'))
  }

  /**
   * The venue's account log — fee, realised P&L and price per fill,
   * liquidation or funding entry, newest first, read-only. Only Kraken
   * Futures answers; every other venue answers NOTOK, never throws.
   */
  async getAccountLog(
    _beforeMs?: number,
    _count?: number,
  ): Promise<BaseReturn<AccountLogEntry[]>> {
    return this.returnBad(
      this.getEmptyTimeProfile(),
      [],
    )(new Error('Account log is not available for this exchange'))
  }

  /**
   * The unified account as the venue reports it (margin mode, wallet figures,
   * spot order limit, open linear positions): a read-only diagnostic, not a
   * sizing input. Only Bybit answers; every other venue answers NOTOK.
   */
  async getVenueAccount(
    _symbol?: string,
    _side?: string,
  ): Promise<BaseReturn<VenueAccount>> {
    return this.returnBad(
      this.getEmptyTimeProfile(),
      [],
    )(new Error('Venue account read is not available for this exchange'))
  }

  /**
   * Whether this key's spot and futures legs see ONE wallet (a unified
   * account), so the per-leg `/balance` answers are the same money read
   * several times. The caller links such legs and stores the wallet once;
   * summing them is what double-counted unified accounts in the portfolio.
   *
   * `false` = separate wallets per product line; `null` = not determinable
   * right now (a failed lookup) — callers must then keep whatever they had,
   * never treat it as `false`. Venues whose unified accounts are linked by
   * other means (Bybit, OKX) keep the default.
   */
  async getSharedWallet(): Promise<BaseReturn<boolean | null>> {
    return this.returnGood<boolean | null>(this.getEmptyTimeProfile(), [])(null)
  }

  /**
   * Executions on the ACCOUNT, newest first, for reconciling what the venue
   * actually did against what we recorded. Distinct from {@link getTrades},
   * which is the public tape for a symbol.
   *
   * `sinceMs` pages backwards through history; callers walk it until they have
   * covered the window they care about. An empty array means "no more" — the
   * default here, for every venue that publishes no such history, so a caller
   * that asks gets a clean empty answer rather than an error.
   *
   * Read-only, and heavier than an ordinary REST call on most venues: it must
   * go through the same rate-limit accounting as any other history endpoint.
   */
  async getAccountFills(
    _sinceMs?: number,
    _symbol?: string,
  ): Promise<BaseReturn<AccountFill[]>> {
    return this.returnGood<AccountFill[]>(this.getEmptyTimeProfile(), [])([])
  }

  /**
   * The API wallets ("agents") approved on this account, with their expiry.
   * Only wallet-signed venues that list them (Aster) answer; NOTOK elsewhere.
   */
  async getAgents(): Promise<BaseReturn<ExchangeAgent[]>> {
    return this.returnBad(
      this.getEmptyTimeProfile(),
      [],
    )(new Error('Method not supported'))
  }

  /**
   * Every wallet that approved our builder fee, read with the BUILDER's own
   * credentials (one call for all users). Complete or NOTOK, never partial.
   * Only Aster answers; NOTOK elsewhere.
   */
  async getBuilderApprovedUsers(): Promise<BaseReturn<BuilderApprovedUser[]>> {
    return this.returnBad(
      this.getEmptyTimeProfile(),
      [],
    )(new Error('Method not supported'))
  }

  /** Open order abstract function
   * @param {OrderTypes} order.side BUY or SELL
   * @param {number} order.quantity quantity
   * @param {number} order.price limit price
   * @param {string} order.newClientOrderId order id
   * @return {Promise<BaseReturn<Order>>} Order data
   */
  abstract openOrder(order: {
    symbol: string
    side: OrderTypes
    quantity: number
    price: number
    newClientOrderId?: string
    type?: OrderTypeT
    reduceOnly?: boolean
    marginType?: MarginType
  }): Promise<BaseReturn<CommonOrder>>

  /** Open order abstract function
   * @param {string} symbol pair
   * @param {string} newClientOrderId order id
   * @return {Promise<BaseReturn<Order>>}  order data
   */
  abstract getOrder({
    symbol,
    newClientOrderId,
  }: {
    symbol: string
    newClientOrderId: string
    /** When the caller tried to place the order (epoch ms). Optional hint. */
    since?: number
  }): Promise<BaseReturn<CommonOrder>>

  /** Cancel order
   * @param {string} symbol pair
   * @param {string} newClientOrderId order id
   * @return {<BaseReturn<Order>>}  order data
   */
  abstract cancelOrder({
    symbol,
    newClientOrderId,
  }: {
    symbol: string
    newClientOrderId?: string
  }): Promise<BaseReturn<CommonOrder>>

  /** Get latest price for a given pair
   * @param {string} symbol symbol to look for
   * @returns {Promise<BaseReturn<number>>} latest price
   */
  abstract latestPrice(symbol: string): Promise<BaseReturn<number>>

  /** Get exchange info for given pair
   * @param {string} symbol symbol to look for
   * @return {Promise<ExchangeInfo>} Promise\<EchangeInfo> for quoted asset: min order, min step, max order, for base asset: min order and for pair max orders
   */
  abstract getExchangeInfo(symbol: string): Promise<BaseReturn<ExchangeInfo>>

  /** Get exchange info for all pair
   * @return {Promise<BaseReturn<(ExchangeInfo & { pair: string })[]>>} for quoted asset: min order, min step, max order, for base asset: min order and for pair max orders
   */
  abstract getAllExchangeInfo(): Promise<
    BaseReturn<(ExchangeInfo & { pair: string })[]>
  >

  /**
   * Best bid and best ask for a pair, read from the venue's public ticker at
   * call time. Callers price a chasing limit on the waiting side of the book
   * from it (a buy at the bid, a sell at the ask). Exchanges that do not
   * override it report "not supported"; callers fall back to the last price.
   */
  async bookTicker(_symbol: string): Promise<BaseReturn<BookTicker>> {
    return this.returnBad(
      this.getEmptyTimeProfile(),
      [],
    )(new Error('Method not supported'))
  }

  /**
   * Authoritative, account-scoped SPOT instrument universe. Only exchanges whose
   * per-account tradeable set diverges from the public feed override this
   * (OKX Europe: eea.okx.com returns USDC/EUR spot, not the global USDT list).
   * Requires API credentials on the instance. Default: not supported.
   */
  async getAccountSpotExchangeInfo(): Promise<
    BaseReturn<(ExchangeInfo & { pair: string })[]>
  > {
    return this.returnBad(
      this.getEmptyTimeProfile(),
      [],
    )(new Error('Method not supported'))
  }

  /**
   * Authoritative, account-scoped FUTURES instrument universe. Only OKX Europe
   * (eea.okx.com) overrides this — its X-Perps (instType=FUTURES, ruleType=xperp)
   * are only visible via the private account endpoint. Default: not supported.
   */
  async getAccountFuturesExchangeInfo(): Promise<
    BaseReturn<(ExchangeInfo & { pair: string })[]>
  > {
    return this.returnBad(
      this.getEmptyTimeProfile(),
      [],
    )(new Error('Method not supported'))
  }

  /** Get all open orders for given pair
   * @param {string} symbol symbol to look for
   * @param {boolean} returnOrders return orders or orders count
   * @return {Promise<BaseReturn<number>> | Promise<BaseReturn<Order>>} Promise\<BaseReturn> array of opened orders
   */
  abstract getAllOpenOrders(
    symbol: string,
    returnOrders?: false,
  ): Promise<BaseReturn<number>>
  abstract getAllOpenOrders(
    symbol: string,
    returnOrders: true,
  ): Promise<BaseReturn<CommonOrder[]>>
  abstract getAllOpenOrders(
    symbol: string,
    returnOrders: boolean,
  ): Promise<BaseReturn<number> | BaseReturn<CommonOrder[]>>

  /**
   * Open orders with nothing left out to save requests. Same as the plain read
   * unless the exchange overrides it.
   */
  getAllOpenOrdersFull(
    symbol: string,
    returnOrders: boolean,
  ): Promise<BaseReturn<number> | BaseReturn<CommonOrder[]>> {
    return this.getAllOpenOrders(symbol, returnOrders)
  }

  /** Get user fees for given pair
   * @param {string} symbol symbol to look for
   * @return {Promise<BaseReturn<UserFee>>} Promise\<BaseReturn> object of maker and taker fees {maker: number; taker: number}
   */
  abstract getUserFees(symbol: string): Promise<BaseReturn<UserFee>>

  /** Get user fees for all pair
   * @return {Promise<BaseReturn<(UserFee & {pair: string})[]>>} Promise\<BaseReturn> object of maker and taker fees {maker: number; taker: number}
   */
  abstract getAllUserFees(): Promise<BaseReturn<(UserFee & { pair: string })[]>>

  /**
   * Get candles data for given interval
   * @param {string} symbol Symbol
   * @param {ExchangeIntervals} interval Interval
   * @param {number} from From time in ms
   * @param {number} [to] To time in ms
   * @param {number} [count] Data count
   */
  abstract getCandles(
    symbol: string,
    interval: ExchangeIntervals,
    from?: number,
    to?: number,
    count?: number,
  ): Promise<BaseReturn<CandleResponse[]>>

  abstract getTrades(
    symbol: string,
    fromId?: number,
    startTime?: number,
    endTime?: number,
  ): Promise<BaseReturn<TradeResponse[]>>

  /**
   * Get settled funding rate history for a futures symbol.
   * @param {string} symbol Universal symbol
   * @param {number} [from] Start time (ms, inclusive)
   * @param {number} [to] End time (ms, inclusive)
   * @param {number} [limit] Max records
   */
  abstract getFundingRateHistory(
    symbol: string,
    from?: number,
    to?: number,
    limit?: number,
  ): Promise<BaseReturn<FundingRateResponse[]>>

  /**
   * Get all prices
   */
  abstract getAllPrices(): Promise<BaseReturn<AllPricesResponse[]>>

  /**
   * Update leverage
   * @param {PositionSide} [side] The only side to change, where the venue keeps
   * leverage per side (hedge mode, isolated margin). Absent, `BOTH`, or any
   * other venue or mode: both sides
   */
  abstract futures_changeLeverage(
    symbol: string,
    leverage: number,
    side?: PositionSide,
  ): Promise<BaseReturn<number>>

  /**
   * Update margin type
   * @param {MarginType} margin Margin type
   */
  abstract futures_changeMarginType(
    symbol: string,
    margin: MarginType,
    leverage: number,
  ): Promise<BaseReturn<MarginType>>

  /**
   * Get usage
   */
  abstract getUsage(): { type: string; value: number }[]

  abstract futures_getHedge(_symbol?: string): Promise<BaseReturn<boolean>>

  abstract futures_setHedge(value: boolean): Promise<BaseReturn<boolean>>

  abstract futures_leverageBracket(): Promise<BaseReturn<LeverageBracket[]>>

  abstract futures_getPositions(
    symbol?: string,
  ): Promise<BaseReturn<PositionInfo[]>>

  /** Positions with nothing left out to save requests, as `getAllOpenOrdersFull`. */
  futures_getPositionsFull(
    symbol?: string,
  ): Promise<BaseReturn<PositionInfo[]>> {
    return this.futures_getPositions(symbol)
  }

  abstract cancelOrderByOrderIdAndSymbol(order: {
    symbol: string
    orderId: string
  }): Promise<BaseReturn<CommonOrder>>

  abstract getUid(): Promise<BaseReturn<string | number>>

  abstract getAffiliate(uid: string | number): Promise<BaseReturn<boolean>>

  abstract getRebateRecords(
    timestamp: number,
    startTime?: number,
    endTime?: number,
  ): Promise<BaseReturn<RebateRecord[]>>

  abstract getRebateOverview(
    timestamp: number,
  ): Promise<BaseReturn<RebateOverview>>

  /**
   * What the exchange says these credentials are allowed to do — above all,
   * whether they can withdraw. Gainium only ever needs read + trade, and until
   * this existed we relied on users happening to create trade-only keys.
   *
   * Concrete (not abstract) on purpose: an exchange that cannot answer inherits
   * `unknown` and nothing downstream breaks. Overriding is opt-in per venue,
   * and `unknown` must never be read as a failure.
   */
  async getKeyPermissions(): Promise<KeyPermissions> {
    return unknownPermissions(
      'This exchange does not expose API-key permissions',
    )
  }

  /**
   * Does THIS set of user credentials earn us broker commission?
   *
   * Signed with the *user's* key, not ours — the referral program answers about
   * whichever account signs the request, which is the only reason a per-user
   * answer is possible at all. Our own broker key would just describe us.
   *
   * Concrete (not abstract) on purpose, same as {@link getKeyPermissions}: a
   * venue with no referral API inherits `supported: false`, and callers must
   * read that as "no opinion", never as "not earning" — writing it down as
   * `earning: false` would quietly mark every non-Binance user as dead weight.
   */
  async getReferralStatus(): Promise<BaseReturn<ReferralStatus>> {
    return this.returnGood<ReferralStatus>(
      this.getEmptyTimeProfile(),
      [],
    )({
      code: '',
      isNewUser: false,
      rebateWorking: false,
      earning: false,
      supported: false,
    })
  }

  /**
   * Label these credentials with `customerId` inside the referral program, so
   * the broker-side per-trader report can be joined back to a real user.
   *
   * Without this the venue reports a MASKED email and per-user attribution is
   * impossible. Signed with the user's key — it writes nothing but a label and
   * moves no money. Returns `false` where unsupported.
   */
  async setReferralCustomerId(
    _customerId: string,
  ): Promise<BaseReturn<boolean>> {
    return this.returnGood<boolean>(this.getEmptyTimeProfile(), [])(false)
  }

  /**
   * Per-trader volume + rebate, signed with OUR broker key (not a user's).
   * Empty where the venue publishes no such breakdown.
   */
  async getTraderSummary(
    _startTime?: number,
    _endTime?: number,
    _customerId?: string,
  ): Promise<BaseReturn<TraderSummary[]>> {
    return this.returnGood<TraderSummary[]>(this.getEmptyTimeProfile(), [])([])
  }
}

export default AbsctractExchange
