import {
  AccountFill,
  BuilderApprovedUser,
  ExchangeAgent,
  AllPricesResponse,
  BaseReturn,
  BatchOpenOrder,
  BatchOpenResult,
  CandleResponse,
  FundingRateResponse,
  CommonOrder,
  ExchangeEnum,
  ExchangeInfo,
  ExchangeIntervals,
  FreeAsset,
  RawBalanceRow,
  AccountLogEntry,
  VenueAccount,
  UserFee,
  MarginType,
  TradeTypeEnum,
  LeverageBracket,
  PositionInfo,
  TradeResponse,
  Futures,
  CoinbaseKeysType,
  VerifyResponse,
  RebateRecord,
  RebateOverview,
  ReferralStatus,
  TraderSummary,
  OKXSource,
  BybitHost,
  KeyPermissions,
} from './types'
import { unknownPermissions } from './helpers/keyPermissions'
import AbstractExchange, { type BookTicker } from './abstractExchange'
import ExchangeChooser from './helpers/exchangeChooser'
import { isExchangeEnabled } from '../utils/adminConfig'
import {
  AuthData,
  CreateOrderDto,
  ChangeLeverageDto,
  ChangeMarginDto,
} from './exchange.controller'
import verifiers from './helpers/verify'
import { getCandles, getPrices } from './helpers/additionalApis'
import { HttpException } from '@nestjs/common'
import kucoinMethods from './exchanges/kucoin/api'
import Bybit from './exchanges/bybit'

export class ExchangeService {
  async getLatestPriceInExchange(
    exchange: ExchangeEnum,
    symbol: string,
  ): Promise<BaseReturn<number>> {
    return this.getExchange(exchange).latestPrice(symbol)
  }

  async getBookTickerInExchange(
    exchange: ExchangeEnum,
    symbol: string,
  ): Promise<BaseReturn<BookTicker>> {
    return this.getExchange(exchange).bookTicker(symbol)
  }

  async getAllPrices(
    exchange: ExchangeEnum,
  ): Promise<BaseReturn<AllPricesResponse[]>> {
    return this.getExchange(exchange).getAllPrices()
  }

  async getExchangeInfo(
    symbol: string,
    exchange: ExchangeEnum,
  ): Promise<BaseReturn<ExchangeInfo>> {
    return this.getExchange(exchange).getExchangeInfo(symbol)
  }

  async getAllExchangeInfo(
    exchange: ExchangeEnum,
    okxSource?: OKXSource,
  ): Promise<BaseReturn<(ExchangeInfo & { pair: string })[]>> {
    return this.getExchange(
      exchange,
      undefined,
      undefined,
      undefined,
      undefined,
      okxSource,
    ).getAllExchangeInfo()
  }

  /**
   * Authenticated, account-scoped SPOT instrument list — for OKX Europe accounts
   * (`okxsource=my`) whose authoritative universe (USDC/EUR spot) is only visible
   * via the exchange's private endpoint, not the public feed. Non-OKX exchanges
   * fall through to the abstract default ("not supported").
   */
  async getAccountSpotExchangeInfo(
    auth: AuthData,
  ): Promise<BaseReturn<(ExchangeInfo & { pair: string })[]>> {
    return this.getExchange(
      auth.exchange,
      auth.key,
      auth.secret,
      auth.passphrase,
      auth.keystype,
      auth.okxsource,
      auth.code,
      auth.bybithost,
      auth.subaccount,
    ).getAccountSpotExchangeInfo()
  }

  /**
   * Authenticated, account-scoped FUTURES instrument list — for OKX Europe accounts
   * (`okxsource=my`) whose X-Perps universe is only visible via the private endpoint.
   * `auth.exchange` must be a futures market (okxLinear). Non-OKX exchanges fall
   * through to the abstract default ("not supported").
   */
  async getAccountFuturesExchangeInfo(
    auth: AuthData,
  ): Promise<BaseReturn<(ExchangeInfo & { pair: string })[]>> {
    return this.getExchange(
      auth.exchange,
      auth.key,
      auth.secret,
      auth.passphrase,
      auth.keystype,
      auth.okxsource,
      auth.code,
      auth.bybithost,
      auth.subaccount,
    ).getAccountFuturesExchangeInfo()
  }

  getCandles(
    exchange: ExchangeEnum,
    interval: ExchangeIntervals,
    symbol: string,
    from?: number,
    to?: number,
    count?: number,
  ): Promise<BaseReturn<CandleResponse[]>> {
    return this.getExchange(exchange).getCandles(
      symbol,
      interval,
      from,
      to,
      count,
    )
  }

  getFundingRateHistory(
    exchange: ExchangeEnum,
    symbol: string,
    from?: number,
    to?: number,
    limit?: number,
  ): Promise<BaseReturn<FundingRateResponse[]>> {
    return this.getExchange(exchange).getFundingRateHistory(
      symbol,
      from,
      to,
      limit,
    )
  }

  getTrades(
    exchange: ExchangeEnum,
    symbol: string,
    fromId?: number,
    startTime?: number,
    endTime?: number,
  ): Promise<BaseReturn<TradeResponse[]>> {
    return this.getExchange(exchange).getTrades(
      symbol,
      fromId,
      startTime,
      endTime,
    )
  }

  cancelOrder(
    body: {
      symbol: string
      newClientOrderId: string
    },
    auth: AuthData,
  ): Promise<BaseReturn<CommonOrder>> {
    return this.getExchange(
      auth.exchange,
      auth.key,
      auth.secret,
      auth.passphrase,
      auth.keystype,
      auth.okxsource,
      auth.code,
      auth.bybithost,
      auth.subaccount,
    ).cancelOrder(body)
  }

  getOrder(
    data: { symbol: string; newClientOrderId: string; since?: number },
    auth: AuthData,
  ): Promise<BaseReturn<CommonOrder>> {
    return this.getExchange(
      auth.exchange,
      auth.key,
      auth.secret,
      auth.passphrase,
      auth.keystype,
      auth.okxsource,
      auth.code,
      auth.bybithost,
      auth.subaccount,
    ).getOrder({
      symbol: data.symbol,
      newClientOrderId: data.newClientOrderId,
      ...(data.since !== undefined ? { since: data.since } : {}),
    })
  }

  getOrdersBatch(
    data: { symbol: string; newClientOrderIds: string[] },
    auth: AuthData,
  ): Promise<BaseReturn<CommonOrder[]>> {
    return this.getExchange(
      auth.exchange,
      auth.key,
      auth.secret,
      auth.passphrase,
      auth.keystype,
      auth.okxsource,
      auth.code,
      auth.bybithost,
      auth.subaccount,
    ).getOrdersBatch({
      symbol: data.symbol,
      newClientOrderIds: data.newClientOrderIds ?? [],
    })
  }

  cancelOrdersBatch(
    data: { symbol: string; newClientOrderIds: string[] },
    auth: AuthData,
  ): Promise<BaseReturn<CommonOrder[]>> {
    return this.getExchange(
      auth.exchange,
      auth.key,
      auth.secret,
      auth.passphrase,
      auth.keystype,
      auth.okxsource,
      auth.code,
      auth.bybithost,
      auth.subaccount,
    ).cancelOrdersBatch({
      symbol: data.symbol,
      newClientOrderIds: data.newClientOrderIds ?? [],
    })
  }

  openOrdersBatch(
    data: { symbol: string; orders: BatchOpenOrder[] },
    auth: AuthData,
  ): Promise<BaseReturn<BatchOpenResult[]>> {
    return this.getExchange(
      auth.exchange,
      auth.key,
      auth.secret,
      auth.passphrase,
      auth.keystype,
      auth.okxsource,
      auth.code,
      auth.bybithost,
      auth.subaccount,
    ).openOrdersBatch({
      symbol: data.symbol,
      orders: data.orders ?? [],
    })
  }

  getAllOpenOrders(
    data: { symbol?: string; returnOrders: boolean; full?: boolean },
    auth: AuthData,
  ): Promise<BaseReturn<CommonOrder[] | number>> {
    const exchange = this.getExchange(
      auth.exchange,
      auth.key,
      auth.secret,
      auth.passphrase,
      auth.keystype,
      auth.okxsource,
      auth.code,
      auth.bybithost,
      auth.subaccount,
    )
    return data.full
      ? exchange.getAllOpenOrdersFull(data.symbol, data.returnOrders)
      : exchange.getAllOpenOrders(data.symbol, data.returnOrders)
  }

  createOrder(
    body: CreateOrderDto,
    auth: AuthData,
  ): Promise<BaseReturn<CommonOrder>> {
    return this.getExchange(
      auth.exchange,
      auth.key,
      auth.secret,
      auth.passphrase,
      auth.keystype,
      auth.okxsource,
      auth.code,
      auth.bybithost,
      auth.subaccount,
    ).openOrder(body)
  }

  getAllUserFees(
    auth: AuthData,
  ): Promise<BaseReturn<(UserFee & { pair: string })[]>> {
    return this.getExchange(
      auth.exchange,
      auth.key,
      auth.secret,
      auth.passphrase,
      auth.keystype,
      auth.okxsource,
      auth.code,
      auth.bybithost,
      auth.subaccount,
    ).getAllUserFees()
  }

  getUserFees(symbol: string, auth: AuthData): Promise<BaseReturn<UserFee>> {
    return this.getExchange(
      auth.exchange,
      auth.key,
      auth.secret,
      auth.passphrase,
      auth.keystype,
      auth.okxsource,
      auth.code,
      auth.bybithost,
      auth.subaccount,
    ).getUserFees(symbol)
  }

  getUserBalance(auth: AuthData): Promise<BaseReturn<FreeAsset>> {
    return this.getExchange(
      auth.exchange,
      auth.key,
      auth.secret,
      auth.passphrase,
      auth.keystype,
      auth.okxsource,
      auth.code,
      auth.bybithost,
      auth.subaccount,
    ).getBalance()
  }

  getUserRawBalance(auth: AuthData): Promise<BaseReturn<RawBalanceRow[]>> {
    return this.getExchange(
      auth.exchange,
      auth.key,
      auth.secret,
      auth.passphrase,
      auth.keystype,
      auth.okxsource,
      auth.code,
      auth.bybithost,
      auth.subaccount,
    ).getRawBalance()
  }

  getMarginAvailableUsd(auth: AuthData): Promise<BaseReturn<number | null>> {
    return this.getExchange(
      auth.exchange,
      auth.key,
      auth.secret,
      auth.passphrase,
      auth.keystype,
      auth.okxsource,
      auth.code,
      auth.bybithost,
      auth.subaccount,
    ).getMarginAvailableUsd()
  }

  getSharedWallet(auth: AuthData): Promise<BaseReturn<boolean | null>> {
    return this.getExchange(
      auth.exchange,
      auth.key,
      auth.secret,
      auth.passphrase,
      auth.keystype,
      auth.okxsource,
      auth.code,
      auth.bybithost,
      auth.subaccount,
    ).getSharedWallet()
  }

  getAgents(auth: AuthData): Promise<BaseReturn<ExchangeAgent[]>> {
    return this.getExchange(
      auth.exchange,
      auth.key,
      auth.secret,
      auth.passphrase,
      auth.keystype,
      auth.okxsource,
      auth.code,
      auth.bybithost,
      auth.subaccount,
    ).getAgents()
  }

  getBuilderApprovedUsers(
    auth: AuthData,
  ): Promise<BaseReturn<BuilderApprovedUser[]>> {
    return this.getExchange(
      auth.exchange,
      auth.key,
      auth.secret,
      auth.passphrase,
      auth.keystype,
      auth.okxsource,
      undefined,
      auth.bybithost,
      auth.subaccount,
    ).getBuilderApprovedUsers()
  }

  getAccountFills(
    auth: AuthData,
    sinceMs?: number,
    symbol?: string,
  ): Promise<BaseReturn<AccountFill[]>> {
    return this.getExchange(
      auth.exchange,
      auth.key,
      auth.secret,
      auth.passphrase,
      auth.keystype,
      auth.okxsource,
      auth.code,
      auth.bybithost,
      auth.subaccount,
    ).getAccountFills(sinceMs, symbol || undefined)
  }

  getAccountLog(
    auth: AuthData,
    beforeMs?: number,
    count?: number,
  ): Promise<BaseReturn<AccountLogEntry[]>> {
    return this.getExchange(
      auth.exchange,
      auth.key,
      auth.secret,
      auth.passphrase,
      auth.keystype,
      auth.okxsource,
      auth.code,
      auth.bybithost,
      auth.subaccount,
    ).getAccountLog(beforeMs, count)
  }

  getVenueAccount(
    auth: AuthData,
    symbol?: string,
    side?: string,
  ): Promise<BaseReturn<VenueAccount>> {
    return this.getExchange(
      auth.exchange,
      auth.key,
      auth.secret,
      auth.passphrase,
      auth.keystype,
      auth.okxsource,
      auth.code,
      auth.bybithost,
      auth.subaccount,
    ).getVenueAccount(symbol, side)
  }

  verifyUser(
    tradeType: TradeTypeEnum,
    auth: AuthData,
  ): Promise<VerifyResponse> {
    return verifiers.verifyExchange(
      tradeType,
      auth.exchange,
      auth.key ?? '',
      auth.secret ?? '',
      auth.passphrase ?? '',
      auth.keystype,
      auth.okxsource,
      auth.bybithost,
      auth.subaccount,
    )
  }

  /**
   * What the exchange says these credentials may do — chiefly whether they can
   * withdraw, plus any IP allowlist.
   *
   * Separate from `/verify` because a key's permissions can change *after* it
   * passes verification: a user can enable withdrawal on a key that is already
   * connected and trading. This endpoint is what the periodic re-check calls,
   * so re-auditing the fleet does not mean re-running full verification (and
   * cannot accidentally flip a healthy connection's `status`).
   *
   * Always resolves. An exchange that cannot answer yields `unknown`, which
   * callers must treat as "no information", never as "no permission".
   */
  async keyPermissions(auth: AuthData): Promise<KeyPermissions> {
    try {
      return await this.getExchange(
        auth.exchange,
        auth.key,
        auth.secret,
        auth.passphrase,
        auth.keystype,
        auth.okxsource,
        auth.code,
        auth.bybithost,
        auth.subaccount,
      ).getKeyPermissions()
    } catch (e) {
      return unknownPermissions(
        `Permission probe failed: ${(e as Error)?.message ?? e}`,
      )
    }
  }

  async accountType(auth: AuthData): Promise<{ type: number }> {
    const key = auth.key ?? ''
    const secret = auth.secret ?? ''
    const bybit = new Bybit(Futures.null, key, secret)
    return { type: await bybit.getAccountType().then((res) => res.data ?? 1) }
  }

  protected getExchange(
    exchange: ExchangeEnum,
    key?: string,
    secret?: string,
    passphrase?: string,
    keysType?: CoinbaseKeysType,
    okxSource?: OKXSource,
    code?: string,
    bybitHost?: BybitHost,
    subaccount?: boolean,
  ): AbstractExchange {
    if (!isExchangeEnabled(exchange)) {
      throw new HttpException(
        `Exchange ${exchange} is disabled by host configuration`,
        503,
      )
    }
    const factory = ExchangeChooser.chooseExchangeFactory(exchange)
    if (!factory) {
      throw new HttpException(`Exchange is not supported`, 200)
    }
    return factory(
      key,
      secret,
      passphrase,
      undefined,
      keysType,
      okxSource,
      code,
      bybitHost,
      subaccount,
    )
  }

  async getDatafeedPrices(exchange: ExchangeEnum) {
    return getPrices(exchange).catch((e: Error) => {
      throw new HttpException(e.message, 400)
    })
  }

  getDatafeedCandles(
    exchange: ExchangeEnum,
    symbol: string,
    type: string,
    startAt: number,
    endAt: number,
  ) {
    return getCandles(exchange, { symbol, type, startAt, endAt }).catch(
      (e: Error) => {
        throw new HttpException(e.message, 400)
      },
    )
  }

  async getKucoinWS() {
    return kucoinMethods.getWSKucoin()
  }

  async getUsage(exchange: ExchangeEnum) {
    return this.getExchange(exchange).getUsage()
  }

  async futures_changeLeverage(
    data: ChangeLeverageDto,
    auth: AuthData,
  ): Promise<BaseReturn<number>> {
    return this.getExchange(
      auth.exchange,
      auth.key,
      auth.secret,
      auth.passphrase,
      auth.keystype,
      auth.okxsource,
      auth.code,
      auth.bybithost,
      auth.subaccount,
    ).futures_changeLeverage(data.symbol, data.leverage, data.side)
  }

  async futures_setHedge(
    data: { value: boolean },
    auth: AuthData,
  ): Promise<BaseReturn<boolean>> {
    return this.getExchange(
      auth.exchange,
      auth.key,
      auth.secret,
      auth.passphrase,
      auth.keystype,
      auth.okxsource,
      auth.code,
      auth.bybithost,
      auth.subaccount,
    ).futures_setHedge(data.value)
  }

  async futures_getHedge(
    data: { symbol?: string },
    auth: AuthData,
  ): Promise<BaseReturn<boolean>> {
    return this.getExchange(
      auth.exchange,
      auth.key,
      auth.secret,
      auth.passphrase,
      auth.keystype,
      auth.okxsource,
      auth.code,
      auth.bybithost,
      auth.subaccount,
    ).futures_getHedge(data.symbol)
  }

  async futures_changeMarginType(
    data: ChangeMarginDto,
    auth: AuthData,
  ): Promise<BaseReturn<MarginType>> {
    return this.getExchange(
      auth.exchange,
      auth.key,
      auth.secret,
      auth.passphrase,
      auth.keystype,
      auth.okxsource,
      auth.code,
      auth.bybithost,
      auth.subaccount,
    ).futures_changeMarginType(data.symbol, data.margin, data.leverage)
  }

  async futures_leverageBracket(
    auth: AuthData,
  ): Promise<BaseReturn<LeverageBracket[]>> {
    return this.getExchange(
      auth.exchange,
      auth.key,
      auth.secret,
      auth.passphrase,
      auth.keystype,
      auth.okxsource,
      auth.code,
      auth.bybithost,
      auth.subaccount,
    ).futures_leverageBracket()
  }

  async futures_getPositions(
    body: { symbol?: string; full?: boolean },
    auth: AuthData,
  ): Promise<BaseReturn<PositionInfo[]>> {
    const exchange = this.getExchange(
      auth.exchange,
      auth.key,
      auth.secret,
      auth.passphrase,
      auth.keystype,
      auth.okxsource,
      auth.code,
      auth.bybithost,
      auth.subaccount,
    )
    return body.full === true
      ? exchange.futures_getPositionsFull(body.symbol)
      : exchange.futures_getPositions(body.symbol)
  }

  async getUid(auth: AuthData): Promise<BaseReturn<string | number>> {
    return this.getExchange(
      auth.exchange,
      auth.key,
      auth.secret,
      auth.passphrase,
      auth.keystype,
      auth.okxsource,
      auth.code,
      auth.bybithost,
      auth.subaccount,
    ).getUid()
  }

  async getAffiliate(
    uid: string | number,
    auth: AuthData,
  ): Promise<BaseReturn<boolean>> {
    return this.getExchange(
      auth.exchange,
      auth.key,
      auth.secret,
      auth.passphrase,
      auth.keystype,
      auth.okxsource,
      auth.code,
      auth.bybithost,
      auth.subaccount,
    ).getAffiliate(uid)
  }

  async getRebateRecords(
    auth: AuthData,
    timestamp: number,
    startTime?: number,
    endTime?: number,
  ): Promise<BaseReturn<RebateRecord[]>> {
    return this.getExchange(
      auth.exchange,
      auth.key,
      auth.secret,
      auth.passphrase,
      auth.keystype,
      auth.okxsource,
      auth.code,
      auth.bybithost,
      auth.subaccount,
    ).getRebateRecords(timestamp, startTime, endTime)
  }

  async getRebateOverview(
    auth: AuthData,
    timestamp: number,
  ): Promise<BaseReturn<RebateOverview>> {
    return this.getExchange(
      auth.exchange,
      auth.key,
      auth.secret,
      auth.passphrase,
      auth.keystype,
      auth.okxsource,
      auth.code,
      auth.bybithost,
      auth.subaccount,
    ).getRebateOverview(timestamp)
  }

  async getReferralStatus(auth: AuthData): Promise<BaseReturn<ReferralStatus>> {
    return this.getExchange(
      auth.exchange,
      auth.key,
      auth.secret,
      auth.passphrase,
      auth.keystype,
      auth.okxsource,
      auth.code,
      auth.bybithost,
      auth.subaccount,
    ).getReferralStatus()
  }

  async setReferralCustomerId(
    auth: AuthData,
    customerId: string,
  ): Promise<BaseReturn<boolean>> {
    return this.getExchange(
      auth.exchange,
      auth.key,
      auth.secret,
      auth.passphrase,
      auth.keystype,
      auth.okxsource,
      auth.code,
      auth.bybithost,
      auth.subaccount,
    ).setReferralCustomerId(customerId)
  }

  async getTraderSummary(
    auth: AuthData,
    startTime?: number,
    endTime?: number,
    customerId?: string,
  ): Promise<BaseReturn<TraderSummary[]>> {
    return this.getExchange(
      auth.exchange,
      auth.key,
      auth.secret,
      auth.passphrase,
      auth.keystype,
      auth.okxsource,
      auth.code,
      auth.bybithost,
      auth.subaccount,
    ).getTraderSummary(startTime, endTime, customerId)
  }

  async cancelOrderByOrderId(
    body: { symbol: string; orderId: string },
    auth: AuthData,
  ) {
    return this.getExchange(
      auth.exchange,
      auth.key,
      auth.secret,
      auth.passphrase,
      auth.keystype,
      auth.okxsource,
      auth.code,
      auth.bybithost,
      auth.subaccount,
    ).cancelOrderByOrderIdAndSymbol(body)
  }
}
