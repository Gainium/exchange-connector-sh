import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Inject,
  Post,
  Query,
} from '@nestjs/common'
import {
  BatchOpenOrder,
  ExchangeEnum,
  ExchangeIntervals,
  OrderTypes,
  OrderTypeT,
  MarginType,
  PositionSide,
  TradeTypeEnum,
  CoinbaseKeysType,
  OKXSource,
  BybitHost,
} from './types'
import { ExchangeService } from './exchange.service'

export type AuthData = {
  key: string
  secret: string
  passphrase?: string
  exchange: ExchangeEnum
  keystype?: CoinbaseKeysType
  okxsource?: OKXSource
  code?: string
  bybithost?: BybitHost
  subaccount?: boolean
}

export type CreateOrderDto = {
  symbol: string
  side: OrderTypes
  quantity: number
  price: number
  newClientOrderId?: string
  type?: OrderTypeT
  reduceOnly?: boolean
  marginType?: MarginType
  leverage?: number
}

export type ChangeLeverageDto = {
  symbol: string
  leverage: number
  /** The only side to change, where long and short have their own leverage.
   * Absent or `BOTH`: both sides. */
  side?: PositionSide
}

export type ChangeMarginDto = {
  symbol: string
  margin: MarginType
  leverage: number
}

@Controller()
export class ExchangeController {
  constructor(
    @Inject(ExchangeService) protected exchangeService: ExchangeService,
  ) {}

  @Get('/latestPrice')
  async getLatestPrice(
    @Query('symbol') symbol: string,
    @Query('exchange') exchange: ExchangeEnum,
  ) {
    return this.exchangeService.getLatestPriceInExchange(exchange, symbol)
  }

  @Get('/bookTicker')
  async getBookTicker(
    @Query('symbol') symbol: string,
    @Query('exchange') exchange: ExchangeEnum,
  ) {
    return this.exchangeService.getBookTickerInExchange(exchange, symbol)
  }

  @Get('/exchange')
  async getExchangeInfo(
    @Query('symbol') symbol: string,
    @Query('exchange') exchange: ExchangeEnum,
  ) {
    return this.exchangeService.getExchangeInfo(symbol, exchange)
  }

  @Get('/exchange/all')
  async getAllExchangeInfo(
    @Query('exchange') exchange: ExchangeEnum,
    // Optional OKX origin. `my` routes okxLinear to the OKX Europe X-Perp universe
    // (eea.okx.com, instType=FUTURES/xperp) instead of the global SWAP feed. Public
    // data, so no keys needed — used by the keyless EU-perp pairs refresh.
    @Query('okxsource') okxsource?: OKXSource,
  ) {
    return this.exchangeService.getAllExchangeInfo(exchange, okxsource)
  }

  /**
   * Authenticated, account-scoped SPOT instruments (OKX Europe `okxsource=my`).
   * Keys + okxsource arrive as headers (AuthData), same as /balance et al.
   */
  @Get('/exchange/account')
  async getAccountSpotExchangeInfo(@Headers() headers: AuthData) {
    return this.exchangeService.getAccountSpotExchangeInfo(headers)
  }

  /**
   * Authenticated, account-scoped FUTURES instruments (OKX Europe X-Perps,
   * `okxsource=my`). Keys + okxsource arrive as headers (AuthData); `exchange`
   * must be a futures market (okxLinear).
   */
  @Get('/exchange/account/futures')
  async getAccountFuturesExchangeInfo(@Headers() headers: AuthData) {
    return this.exchangeService.getAccountFuturesExchangeInfo(headers)
  }

  @Get('/candles')
  async getCandles(
    @Query('exchange') exchange: ExchangeEnum,
    @Query('interval') interval: ExchangeIntervals,
    @Query('symbol') symbol: ExchangeIntervals,
    @Query('from') from: number = null,
    @Query('to') to: number = null,
    @Query('count') count: number = null,
  ) {
    return this.exchangeService.getCandles(
      exchange,
      interval,
      symbol,
      from,
      to,
      count,
    )
  }

  @Get('/fundingRateHistory')
  async getFundingRateHistory(
    @Query('exchange') exchange: ExchangeEnum,
    @Query('symbol') symbol: string,
    @Query('from') from: number = null,
    @Query('to') to: number = null,
    @Query('limit') limit: number = null,
  ) {
    return this.exchangeService.getFundingRateHistory(
      exchange,
      symbol,
      from,
      to,
      limit,
    )
  }

  @Get('/trades')
  async getTrades(
    @Query('exchange') exchange: ExchangeEnum,
    @Query('symbol') symbol: ExchangeIntervals,
    @Query('fromId') fromId: number = null,
    @Query('startTime') startTime: number = null,
    @Query('endTime') endTime: number = null,
  ) {
    return this.exchangeService.getTrades(
      exchange,
      symbol,
      fromId,
      startTime,
      endTime,
    )
  }

  @Get('/prices')
  async getAllPrices(@Query('exchange') exchange: ExchangeEnum) {
    return this.exchangeService.getAllPrices(exchange)
  }

  @Post('/order')
  async createOrder(
    @Body() body: CreateOrderDto,
    @Headers() headers: AuthData,
  ) {
    return this.exchangeService.createOrder(body, headers)
  }

  @Get('/order')
  async getOrder(
    @Query('newClientOrderId') newClientOrderId: string,
    @Query('symbol') symbol: string,
    @Headers() headers: AuthData,
    /**
     * Optional: when the caller tried to place the order (epoch ms). Lets a
     * venue whose history has a default time window search back far enough
     * to say the order does not exist (Bybit). Ignored by the others.
     */
    @Query('since') since?: string,
  ) {
    const placedAt = since !== undefined ? Number(since) : NaN
    return this.exchangeService.getOrder(
      {
        newClientOrderId,
        symbol,
        ...(Number.isFinite(placedAt) && placedAt > 0
          ? { since: placedAt }
          : {}),
      },
      headers,
    )
  }

  /**
   * POST, not GET: 50 Kraken txids is ~1.9KB of ids, which belongs in a body
   * rather than a query string that has to survive the balancer hop. The path
   * is deliberately outside every `publicUrl` prefix the balancer matches on,
   * so this credentialed call routes to the private (IP-whitelisted) pool.
   */
  @Post('/orders/batch')
  async getOrdersBatch(
    @Body() body: { symbol: string; newClientOrderIds: string[] },
    @Headers() headers: AuthData,
  ) {
    return this.exchangeService.getOrdersBatch(body, headers)
  }

  /**
   * POST for the same two reasons as `/orders/batch`: 50 Kraken txids is ~1.9KB
   * of ids, which belongs in a body rather than a query string that has to
   * survive the balancer hop, and the path is outside every `publicUrl` prefix
   * the balancer matches on, so this credentialed call routes to the private
   * (IP-whitelisted) pool.
   */
  @Post('/orders/cancelBatch')
  async cancelOrdersBatch(
    @Body() body: { symbol: string; newClientOrderIds: string[] },
    @Headers() headers: AuthData,
  ) {
    return this.exchangeService.cancelOrdersBatch(body, headers)
  }

  /** POST + private-pool routing, exactly as above. */
  @Post('/orders/openBatch')
  async openOrdersBatch(
    @Body() body: { symbol: string; orders: BatchOpenOrder[] },
    @Headers() headers: AuthData,
  ) {
    return this.exchangeService.openOrdersBatch(body, headers)
  }

  @Get('/open/all')
  async getAllOpenOrders(
    @Headers() headers: AuthData,
    @Query('symbol') symbol?: string,
    @Query('returnOrders') returnOrders = false,
    @Query('full') full?: string,
  ) {
    return this.exchangeService.getAllOpenOrders(
      { symbol, returnOrders, full: full === 'true' },
      headers,
    )
  }

  @Delete('/order')
  async cancelOrder(
    @Body()
    body: {
      newClientOrderId: string
      symbol: string
    },
    @Headers() headers: AuthData,
  ) {
    return await this.exchangeService.cancelOrder(body, headers)
  }

  @Get('/fees/all')
  async getAllUserFees(@Headers() headers: AuthData) {
    return this.exchangeService.getAllUserFees(headers)
  }

  @Get('/fees')
  async getUserFees(
    @Query('symbol') symbol: string,
    @Headers() headers: AuthData,
  ) {
    return this.exchangeService.getUserFees(symbol, headers)
  }

  @Get('/balance')
  async getUserBalance(@Headers() headers: AuthData) {
    return this.exchangeService.getUserBalance(headers)
  }

  /**
   * Balance rows as the venue reported them, before the free/locked reduction
   * (Kraken spot `BalanceEx` only; every other venue answers NOTOK). Read-only.
   * Outside every balancer `publicUrl` prefix, so it routes to the private pool.
   */
  @Get('/balanceRaw')
  async getUserRawBalance(@Headers() headers: AuthData) {
    return this.exchangeService.getUserRawBalance(headers)
  }

  /**
   * USD margin available on pooled-collateral futures accounts (Kraken Futures
   * flex). `data: null` means the venue has no such pool and the caller should
   * size off the quote-asset balance from `/balance`.
   */
  @Get('/marginAvailableUsd')
  async getMarginAvailableUsd(@Headers() headers: AuthData) {
    return this.exchangeService.getMarginAvailableUsd(headers)
  }

  /**
   * Whether the key's spot and futures legs share one wallet (unified
   * account). `data: null` means undetermined — keep the current linking.
   */
  @Get('/sharedWallet')
  async getSharedWallet(@Headers() headers: AuthData) {
    return this.exchangeService.getSharedWallet(headers)
  }

  /**
   * API wallets ("agents") approved on the account, with expiry (ms) and
   * permissions. Read-only, signed with the account's own agent. Aster only.
   */
  @Get('/agents')
  async getAgents(@Headers() headers: AuthData) {
    return this.exchangeService.getAgents(headers)
  }

  /**
   * Every wallet that approved our builder fee, `{ userAddress, maxFeeRate }`,
   * all pages. Headers carry the BUILDER's wallet (key) and its read-only
   * agent (secret). Complete list or NOTOK. Aster only.
   */
  @Get('/builder/approvedUsers')
  async getBuilderApprovedUsers(@Headers() headers: AuthData) {
    return this.exchangeService.getBuilderApprovedUsers(headers)
  }

  /**
   * Executions on the account, newest first — NOT the public tape (`/trades`).
   * Read-only, for reconciling what the venue did against what we recorded.
   * `since` (ms) pages backwards through history. `symbol` narrows the read
   * to one pair; a venue whose fill feed is per-symbol (Binance futures)
   * answers only when it is given.
   */
  @Get('/accountFills')
  async getAccountFills(
    @Headers() headers: AuthData,
    @Query('since') since: string = null,
    @Query('symbol') symbol: string = null,
  ) {
    return this.exchangeService.getAccountFills(
      headers,
      since ? +since : undefined,
      symbol || undefined,
    )
  }

  /**
   * The venue's account log, newest first — fee, realised P&L, price and
   * execution id per fill / liquidation / funding entry. Read-only. Only
   * Kraken Futures answers; elsewhere NOTOK. `before` (ms) pages backwards,
   * `count` defaults to 100 (max 500).
   */
  @Get('/accountLog')
  async getAccountLog(
    @Headers() headers: AuthData,
    @Query('before') before: string = null,
    @Query('count') count: string = null,
  ) {
    return this.exchangeService.getAccountLog(
      headers,
      before ? +before : undefined,
      count ? +count : undefined,
    )
  }

  /**
   * The unified account as the venue reports it, for one spot symbol and side
   * (spec 073). Read-only diagnostic; only Bybit answers.
   */
  @Get('/venueAccount')
  async getVenueAccount(
    @Headers() headers: AuthData,
    @Query('symbol') symbol?: string,
    @Query('side') side?: string,
  ) {
    return this.exchangeService.getVenueAccount(headers, symbol, side)
  }

  @Get('/accountType')
  async accountType(@Headers() headers: AuthData) {
    const result = await this.exchangeService.accountType(headers)
    return result
  }

  @Get('/verify')
  async verifyUser(
    @Headers() headers: AuthData,
    @Query('tradeType') tradeType?: TradeTypeEnum,
  ) {
    return this.exchangeService.verifyUser(tradeType, headers)
  }

  /**
   * Read-only audit of what a key is allowed to do (withdrawal, transfer, IP
   * binding). Used by main-app's periodic re-check — permissions can be
   * widened after a key has already passed verification.
   */
  @Get('/keyPermissions')
  async keyPermissions(@Headers() headers: AuthData) {
    return this.exchangeService.keyPermissions(headers)
  }

  @Get('datafeed/prices')
  async getDatafeedPrices(@Query('exchange') exchange: ExchangeEnum) {
    return this.exchangeService.getDatafeedPrices(exchange)
  }

  @Get('datafeed/candles')
  async getDatafeedCandles(
    @Query('exchange') exchange: ExchangeEnum,
    @Query('symbol') symbol: string,
    @Query('type') type: string,
    @Query('startAt') startAt: number,
    @Query('endAt') endAt: number,
  ) {
    return this.exchangeService.getDatafeedCandles(
      exchange,
      symbol,
      type,
      startAt,
      endAt,
    )
  }

  @Get('kucoin/ws')
  async getKucoinWS() {
    return this.exchangeService.getKucoinWS()
  }

  @Get('usage')
  async getUsage(@Query('exchange') exchange: ExchangeEnum) {
    return this.exchangeService.getUsage(exchange)
  }

  @Post('/leverage')
  async changeLeverage(
    @Body() body: ChangeLeverageDto,
    @Headers() headers: AuthData,
  ) {
    return this.exchangeService.futures_changeLeverage(body, headers)
  }

  @Post('/hedge')
  async changeHedge(
    @Body() body: { value: boolean },
    @Headers() headers: AuthData,
  ) {
    return this.exchangeService.futures_setHedge(body, headers)
  }

  @Get('/hedge')
  async getHedge(
    @Body() body: { symbol?: string },
    @Headers() headers: AuthData,
  ) {
    return this.exchangeService.futures_getHedge(body, headers)
  }

  @Get('/leverageBracket')
  async getLeverageBracket(@Headers() headers: AuthData) {
    return this.exchangeService.futures_leverageBracket(headers)
  }

  @Post('/margin')
  async changeMargin(
    @Body() body: ChangeMarginDto,
    @Headers() headers: AuthData,
  ) {
    return this.exchangeService.futures_changeMarginType(body, headers)
  }

  @Get('/positions')
  async getPositions(
    @Body() body: { symbol?: string; full?: boolean },
    @Headers() headers: AuthData,
  ) {
    return this.exchangeService.futures_getPositions(body, headers)
  }

  @Get('/uid')
  async getUid(@Headers() headers: AuthData) {
    return this.exchangeService.getUid(headers)
  }

  @Get('/affiliate')
  async getAffiliate(
    @Body() body: { uid: string | number },
    @Headers() headers: AuthData,
  ) {
    return this.exchangeService.getAffiliate(body.uid, headers)
  }

  @Get('/rebateRecords')
  async getRebateRecords(
    @Headers() headers: AuthData,
    @Body() body: { timestamp: number; startTime?: number; endTime?: number },
  ) {
    return this.exchangeService.getRebateRecords(
      headers,
      body.timestamp,
      body.startTime,
      body.endTime,
    )
  }

  @Get('/rebateOverview')
  async getRebateOverview(
    @Body() body: { timestamp: number; startTime?: number; endTime?: number },
    @Headers() headers: AuthData,
  ) {
    return this.exchangeService.getRebateOverview(headers, body.timestamp)
  }

  /**
   * Does the caller's user earn us broker commission? Signed with the USER's
   * credentials (the headers), never ours — see `ReferralStatus`.
   */
  @Get('/referralStatus')
  async getReferralStatus(@Headers() headers: AuthData) {
    return this.exchangeService.getReferralStatus(headers)
  }

  /** Label the caller's credentials with `customerId` inside the referral program. */
  @Post('/referralCustomerId')
  async setReferralCustomerId(
    @Body() body: { customerId: string },
    @Headers() headers: AuthData,
  ) {
    return this.exchangeService.setReferralCustomerId(headers, body.customerId)
  }

  /** Per-trader rebate breakdown. Signed with OUR broker key, not a user's. */
  @Get('/traderSummary')
  async getTraderSummary(
    @Body()
    body: { startTime?: number; endTime?: number; customerId?: string },
    @Headers() headers: AuthData,
  ) {
    return this.exchangeService.getTraderSummary(
      headers,
      body.startTime,
      body.endTime,
      body.customerId,
    )
  }

  @Delete('/orders/byId')
  async cancelOrderByOrderId(
    @Body() body: { symbol: string; orderId: string },
    @Headers() headers: AuthData,
  ) {
    return this.exchangeService.cancelOrderByOrderId(body, headers)
  }
}
