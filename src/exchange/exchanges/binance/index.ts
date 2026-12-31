import AbstractExchange, { type BookTicker, Exchange } from '../../abstractExchange'
import { noBookTicker, toBookTicker } from '../bookTicker'
import {
  AccountInformation,
  FuturesAccountInformation,
  FuturesCoinMAccountInformation,
  FuturesAccountAsset,
  OrderResponseResult,
  OrderResponseFull,
  NewSpotOrderParams,
  NewFuturesOrderParams,
  NewOrderResult,
  SpotOrder,
  OrderResult,
  SymbolTradeFee,
  KlinesParams,
  SymbolFromPaginatedRequestFromId,
  FuturesAccountPosition,
  FuturesCoinMAccountPosition,
  OrderStatus,
  OrderType,
  FuturesOrderType,
} from 'binance'
import { USDMClient, CoinMClient, MainClient } from '../../../binance-custom'
import limitHelper from './limit'
import { pooledMarginFromBinance } from './pooledMargin'
import { binanceSpotPriceMultiplier } from './priceBand'
import { futuresAssetBalance } from './futuresBalance'
import {
  binanceTradesToAccountFills,
  binanceSpotTradeAsTrade,
  type BinanceFuturesTrade,
  type BinanceSpotTrade,
} from './accountFills'
import { normalizeOrderFees } from '../../helpers/orderFee'
import {
  BaseReturn,
  CandleResponse,
  FundingRateResponse,
  CommonOrder,
  ExchangeInfo,
  FreeAsset,
  MarginType,
  OrderStatusType,
  OrderTypes,
  OrderTypeT,
  UserFee,
  PositionSide,
  LeverageBracket,
  PositionInfo,
  TradeResponse,
  TimeProfile,
  RebateRecord,
  RebateOverview,
  ReferralStatus,
  TraderSummary,
  KeyPermissions,
  AccountFill,
} from '../../types'
import {
  AllPricesResponse,
  ExchangeDomain,
  ExchangeIntervals,
  StatusEnum,
  Futures,
} from '../../types'
import { getBinanceBase } from '../../helpers/exchaneUtils'
import {
  parseBinanceRestrictions,
  unknownPermissions,
} from '../../helpers/keyPermissions'
import { Logger } from '@nestjs/common'
import { sleep } from '../../../utils/sleepUtils'
import { safeStringify } from '../../../utils/redact'
import { keyFingerprint } from '../../../utils/keyFingerprint'
import { pageCandleRange } from '../../helpers/candlePager'
import { binanceDeliveryTime } from '../../helpers/deliveryTime'
import { timeIntervalMap } from '../okx'

/**
 * Most bars one `/klines` call serves. MEASURED against the live API
 * (spec 024 §2.2): spot clamps an over-ask to 1000 silently — `limit=1500`
 * returns 1000 rows, HTTP 200 — while `fapi`/`dapi` really do serve 1500.
 *
 * These are page sizes for the pager only. The single-call paths keep sending
 * `countData || 1000`: that is a caller's page size, not this cap, and every
 * caller that passes a count relies on getting exactly what it asked for.
 */
const SPOT_CANDLE_PAGE_SIZE = 1000
const FUTURES_CANDLE_PAGE_SIZE = 1500

/**
 * The venue's own trade id for one fill of a spot FULL placement response.
 *
 * Binance sends `tradeId` on every such fill (a JSON integer — the same id
 * the public trade tape and `myTrades` carry), even though the vendor SDK's
 * `OrderFill` type leaves it out. Using it lets a fill be matched to the
 * venue's trade exactly instead of by price/qty/time.
 *
 * Only a positive integer counts as a venue id. Anything else falls back to
 * `${orderId}-${index}`, which can never be mistaken for one: an absent field,
 * and the `-1` Binance reports for SOR allocations, which are not trades on
 * the tape. Emitted as a string, as `CommonOrder.fills[].tradeId` is typed.
 */
const fillTradeId = (
  fill: object,
  orderId: number | string,
  index: number,
): string => {
  // Not on the SDK's `OrderFill` type, so read it untyped.
  const id = (fill as { tradeId?: unknown } | undefined)?.tradeId
  if (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) {
    return `${id}`
  }
  if (typeof id === 'string' && /^[1-9]\d*$/.test(id)) {
    return id
  }
  return `${orderId}-${index}`
}

export enum HttpMethod {
  GET = 'GET',
  HEAD = 'HEAD',
  POST = 'POST',
  PUT = 'PUT',
  DELETE = 'DELETE',
  CONNECT = 'CONNECT',
  OPTIONS = 'OPTIONS',
  TRACE = 'TRACE',
  PATCH = 'PATCH',
}

/**
 * Map Binance USDⓈ-M futures `underlyingType` to our asset class. Binance's
 * `/fapi/v1/exchangeInfo` is the authoritative signal for its TradFi-Perps
 * (RWA) listings:
 *   - `EQUITY` / `KR_EQUITY` / `PREMARKET` → stock (Pre-IPO like OPENAI/ANTHROPIC
 *     is a `PREMARKET` equity); an `ETF` `underlyingSubType` refines to `etf`.
 *   - `COMMODITY` → commodity (gold/silver/oil/natgas, all `TradFi` subtype).
 *   - `INDEX` is Binance's own CRYPTO composite index (BTCDOM/DEFI/ALL, subtype
 *     `Index`) and `COIN` is crypto — both left undefined so they default to
 *     crypto and existing pairs are untouched.
 * Only USDⓈ-M carries these; COIN-M is inverse crypto. See platform Danger List #1.
 */
function binanceFuturesAssetClass(
  underlyingType?: string,
  underlyingSubType?: string[],
): ExchangeInfo['assetClass'] {
  const sub = underlyingSubType || []
  switch (underlyingType) {
    case 'EQUITY':
    case 'KR_EQUITY':
    case 'PREMARKET':
      return sub.includes('ETF') ? 'etf' : 'stock'
    case 'COMMODITY':
      return 'commodity'
    default:
      return undefined
  }
}

/**
 * Render a thrown Binance error as a human string.
 *
 * The SDK's `parseException` does not throw an Error. On any non-2xx it throws
 * a PLAIN OBJECT shaped `{ code, message, body, headers, requestUrl,
 * requestBody, requestOptions }`, where `message` is `response.data?.msg` --
 * i.e. UNDEFINED whenever the venue's error body is not Binance's own
 * `{code,msg}` JSON. `body` is then the parsed response payload, which for a
 * JSON error page is an object.
 *
 * The previous ladder interpolated that object directly, so every such failure
 * reduced to the literal string "[object Object]" -- carried through the
 * connector's `reason`, the balancer and main-app into the user-visible bot
 * error, destroying the only diagnostic the response had. The US domain is
 * hit hardest because it routes through the raw `getPrivate()` call, whose
 * upstream failures (proxy and CDN error pages) are exactly the ones that
 * carry no `msg`.
 *
 * Strings pass through untouched, so existing message matching is unaffected.
 * Non-strings go through `safeStringify`, never `JSON.stringify`: a thrown
 * exchange error has the failing request stapled to it, and the redaction the
 * SDKs advertise is not the redaction you get.
 */
export const describeBinanceError = (e: unknown): string => {
  const render = (v: unknown): string =>
    typeof v === 'string' ? v : safeStringify(v)
  try {
    const err = e as { message?: unknown; body?: unknown } | null
    if (err && err.message != null && err.message !== '') {
      return render(err.message)
    }
    if (err && err.body != null && err.body !== '') {
      return render(err.body)
    }
    if (typeof e === 'string') {
      return e
    }
    if (e instanceof Error) {
      return e.message
    }
    return safeStringify(e)
  } catch {
    // Never let diagnostics throw inside an error path.
    return '<unrenderable exchange error>'
  }
}

class BinanceExchange extends AbstractExchange implements Exchange {
  /** Binance client */
  //protected client?: BinanceType
  protected client?: MainClient
  protected usdmClient?: USDMClient
  protected coinmClient?: CoinMClient
  /** recvWindow binance parameter. Default 30000 */
  protected recvWindow: number
  /** Retry count. Default 10 */
  private retry: number
  /** Array of error codes, after which retyr atttemp is executed */
  private retryErrors: number[]

  protected domain: ExchangeDomain

  protected futures?: Futures

  /**
   * Broker/agent code for this venue, as stored in `brokercodes` — i.e. WITH the
   * `x-` prefix (`x-<code>`). That prefix belongs to `newClientOrderId` only;
   * the apiReferral endpoints want the bare code and answer `AgentCode is not
   * exist` if you hand them the prefixed one. Use {@link referralCode}.
   */
  protected brokerCode?: string

  /** Constructor method
   * @param {string} domain us or com
   * @param {string} key api key
   * @param {string} secret api secret
   * @param _passphrase
   * @param _environment
   * @returns {BinanceExchange} self
   */
  constructor(
    domain: ExchangeDomain,
    futures: Futures,
    key: string,
    secret: string,
    _passphrase?: string,
    _environment?: string,
    // `_keysType` and `_okxSource` are not used here, but they MUST occupy
    // their slots: the factory always passes the full positional tail
    // (key, secret, passphrase, environment, keysType, okxSource, code,
    // bybitHost, subaccount), so omitting them shifts everything after by two
    // — `_code` was silently receiving `keysType` and `_subaccount` was
    // receiving the broker code. Same order as bybit and kraken; do not
    // "tidy up" the unused ones away.
    _keysType?: unknown,
    _okxSource?: string,
    _code?: string,
    _bybitHost?: unknown,
    _subaccount?: boolean,
  ) {
    super({ key, secret })
    this.brokerCode = _code
    this.secret = (this.secret ?? '')
      .replace(/-----BEGIN PRIVATE KEY----- /g, '-----BEGIN PRIVATE KEY-----\n')
      .replace(/ -----END PRIVATE KEY-----/g, '\n-----END PRIVATE KEY-----')
    this.recvWindow = 30000
    this.futures = futures === Futures.null ? this.futures : futures
    try {
      /* this.client =
        binanceKeys === BinanceKeys.hmac
          ? Binance({
              apiKey: this.key ?? '',
              apiSecret: this.secret ?? '',
              httpBase: getBinanceBase(domain),
            })
          : undefined */

      this.client = new MainClient({
        api_key: this.key ?? '',
        api_secret: this.secret ?? '',
        baseUrl: getBinanceBase(domain),
        recvWindow: this.recvWindow,
        beautifyResponses: false,
      })

      // Also on COIN-M: every apiReferral read lives on fapi and selects the
      // market with `type` (1 = USD-M, 2 = COIN-M) — there is no working dapi
      // equivalent. Without this a coin-m instance had no usdmClient and
      // getRebateOverview threw on `undefined.getPrivate`.
      if (this.usdm || this.coinm) {
        this.usdmClient = new USDMClient({
          api_key: this.key ?? '',
          api_secret: this.secret ?? '',
          recvWindow: this.recvWindow,
          beautifyResponses: false,
        })
      }
      if (this.coinm) {
        this.coinmClient = new CoinMClient({
          api_key: this.key ?? '',
          api_secret: this.secret ?? '',
          recvWindow: this.recvWindow,
          beautifyResponses: false,
        })
      }
    } catch (e) {
      Logger.warn(
        `Error connectinng Binance (${getBinanceBase(domain)}), message: ${
          (e as Error)?.message ?? ''
        }`,
      )
    }
    this.domain = domain

    this.retry = 10
    this.retryErrors = [
      -1021, -1000, -1001, -1003, -1004, -1006, -1007, -1015, -1099, 502, -1008,
    ]
  }

  get isNewLimit() {
    return !this.isUs && +new Date() >= 1692921600000
  }

  get isUs() {
    return this.domain === ExchangeDomain.us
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

  /**
   * `getApiKeyPermissions()` is GET /sapi/v1/account/apiRestrictions, which
   * states `enableWithdrawals` and `ipRestrict` outright. Binance.US does not
   * implement the endpoint (the same reason verify() falls back to
   * getAccountInformation there), so it stays `unknown`.
   */
  override async getKeyPermissions(): Promise<KeyPermissions> {
    if (!this.client || this.isUs) {
      return unknownPermissions(
        this.isUs
          ? 'Binance.US does not expose /sapi/v1/account/apiRestrictions'
          : 'Binance client unavailable',
      )
    }
    return this.client
      .getApiKeyPermissions()
      .then(
        (res) =>
          parseBinanceRestrictions(res) ??
          unknownPermissions('Unrecognised Binance apiRestrictions response'),
      )
      .catch((e) =>
        unknownPermissions(
          `Binance apiRestrictions failed: ${e?.message ?? e}`,
        ),
      )
  }

  async getUid(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<string | number>> {
    if (!this.client) {
      return this.errorClient(timeProfile)
    }
    timeProfile =
      (await this.checkLimits('getUid', 'request', 20, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .getAccountInformation()
      .then((accountInfo: AccountInformation) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.returnGood<number>(timeProfile)(accountInfo?.uid ?? -1)
      })
      .catch(
        this.handleBinanceErrors(
          this.getUid,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }
  async getRebateRecords(
    timestamp: number,
    startTime?: number,
    endTime?: number,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<RebateRecord[]>> {
    if (!this.client) {
      return this.errorClient(timeProfile)
    }
    if (!(this.client instanceof MainClient)) {
      return this.errorClient(timeProfile)
    }
    timeProfile =
      (await this.checkLimits(
        'getRebateRecords',
        'request',
        100,
        timeProfile,
      )) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    const params = {
      recvWindow: this.recvWindow,
      startTime,
      endTime,
      limit: 500,
      timestamp,
    }
    if (!params.startTime) {
      delete params.startTime
    }
    if (!params.endTime) {
      delete params.endTime
    }
    // Use the apiReferral endpoint (our program is an API referral partner, not
    // a sub-account broker). It returns per-trade orderId + email, which lets
    // the consumer attribute rebates to users. The broker sub-account endpoint
    // (getBrokerSpotCommissionRebate) only returns subaccountId="null" for us.
    return this.client
      .getPrivate('sapi/v1/apiReferral/rebate/recentRecord', params)
      .then((data: unknown) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.returnGood<RebateRecord[]>(timeProfile)(
          data as RebateRecord[],
        )
      })
      .catch(
        this.handleBinanceErrors(
          this.getRebateRecords,
          timestamp,
          startTime,
          endTime,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }
  async getRebateOverview(
    timestamp: number,
    startTime?: number,
    endTime?: number,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<RebateOverview>> {
    if (!this.client) {
      return this.errorClient(timeProfile)
    }
    timeProfile =
      (await this.checkLimits(
        'getRebateOverview',
        'request',
        100,
        timeProfile,
      )) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    const params = {
      recvWindow: this.recvWindow,
      timestamp,
      type: this.coinm ? 2 : 1,
      startTime,
      endTime,
      limit: 1000,
    }
    if (!params.startTime) {
      delete params.startTime
    }
    if (!params.endTime) {
      delete params.endTime
    }
    return (
      this.usdmClient
        // NO leading slash. The client joins base + endpoint with '/', so a
        // leading one yields `https://fapi.binance.com//fapi/v1/...`, which the
        // CDN in front of Binance rejects with a 403 HTML page rather than a
        // Binance error code — so it does not look like an API failure at all.
        .getPrivate('fapi/v1/apiReferral/rebateVol', params)
        .then((data: RebateOverview) => {
          timeProfile = this.endProfilerTime(timeProfile, 'exchange')
          return this.returnGood<RebateOverview>(timeProfile)(
            data as RebateOverview,
          )
        })
        .catch(
          this.handleBinanceErrors(
            this.getRebateOverview,
            timestamp,
            startTime,
            endTime,
            this.endProfilerTime(timeProfile, 'exchange'),
          ),
        )
    )
  }
  /**
   * The bare agent/broker code for the apiReferral endpoints.
   *
   * `brokercodes` stores the `newClientOrderId` form (`x-<code>`), but the
   * referral API rejects that with `-9000 AgentCode is not exist` and only
   * accepts the code without the prefix. Verified against the live API.
   */
  private get referralCode(): string {
    return (this.brokerCode ?? '').replace(/^x-/, '')
  }

  /**
   * Whether THESE user credentials earn us commission — see {@link ReferralStatus}.
   *
   * Signed with the user's own key: the endpoint reports on whichever account
   * signs it. Spot and futures are separate programs with separate codes, so a
   * spot connection and a futures connection of the same person can disagree.
   */
  override async getReferralStatus(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<ReferralStatus>> {
    const code = this.referralCode
    if (!code) {
      return this.returnGood<ReferralStatus>(timeProfile)({
        code: '',
        isNewUser: false,
        rebateWorking: false,
        earning: false,
        supported: false,
      })
    }
    const client = this.futures ? this.usdmClient : this.client
    if (!client) {
      return this.errorClient(timeProfile)
    }
    timeProfile =
      (await this.checkLimits(
        'getReferralStatus',
        'request',
        100,
        timeProfile,
      )) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    const params = this.futures
      ? {
          brokerId: code,
          type: this.coinm ? 2 : 1,
          recvWindow: this.recvWindow,
        }
      : { apiAgentCode: code, recvWindow: this.recvWindow }
    const path = this.futures
      ? 'fapi/v1/apiReferral/ifNewUser'
      : 'sapi/v1/apiReferral/ifNewUser'
    return client
      .getPrivate(path, params)
      .then((data: unknown) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        // A account outside the program answers `null` rather than an error.
        const raw = (data ?? {}) as {
          ifNewUser?: boolean
          rebateWorking?: boolean
        }
        const isNewUser = raw.ifNewUser === true
        const rebateWorking = raw.rebateWorking === true
        return this.returnGood<ReferralStatus>(timeProfile)({
          code,
          isNewUser,
          rebateWorking,
          earning: isNewUser && rebateWorking,
          supported: true,
        })
      })
      .catch(
        this.handleBinanceErrors(
          this.getReferralStatus,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /**
   * Register `customerId` for these credentials so {@link getTraderSummary}
   * reports them under an id we can join on instead of a masked email.
   * Signed with the user's key; writes a label only.
   */
  override async setReferralCustomerId(
    customerId: string,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<boolean>> {
    const code = this.referralCode
    const client = this.futures ? this.usdmClient : this.client
    if (!code || !client) {
      return this.returnGood<boolean>(timeProfile)(false)
    }
    timeProfile =
      (await this.checkLimits(
        'setReferralCustomerId',
        'request',
        100,
        timeProfile,
      )) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    const params = this.futures
      ? { customerId, brokerId: code, recvWindow: this.recvWindow }
      : { customerId, apiAgentCode: code, recvWindow: this.recvWindow }
    const path = this.futures
      ? 'fapi/v1/apiReferral/userCustomization'
      : 'sapi/v1/apiReferral/userCustomization'
    return client
      .postPrivate(path, params)
      .then(() => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.returnGood<boolean>(timeProfile)(true)
      })
      .catch(
        this.handleBinanceErrors(
          this.setReferralCustomerId,
          customerId,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /**
   * Per-trader volume + rebate for the window, signed with OUR broker key.
   *
   * `customerId` is whatever the trader is registered as; unregistered traders
   * come back as a MASKED email (`el***87@***.com`) which cannot be joined to a
   * user — see {@link setReferralCustomerId}.
   */
  override async getTraderSummary(
    startTime?: number,
    endTime?: number,
    customerId?: string,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<TraderSummary[]>> {
    if (!this.usdmClient) {
      return this.errorClient(timeProfile)
    }
    timeProfile =
      (await this.checkLimits(
        'getTraderSummary',
        'request',
        100,
        timeProfile,
      )) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    const params: Record<string, unknown> = {
      recvWindow: this.recvWindow,
      type: this.coinm ? 2 : 1,
      limit: 1000,
    }
    if (startTime) {
      params.startTime = startTime
    }
    if (endTime) {
      params.endTime = endTime
    }
    if (customerId) {
      params.customerId = customerId
    }
    return this.usdmClient
      .getPrivate('fapi/v1/apiReferral/traderSummary', params)
      .then((data: unknown) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.returnGood<TraderSummary[]>(timeProfile)(
          (data ?? []) as TraderSummary[],
        )
      })
      .catch(
        this.handleBinanceErrors(
          this.getTraderSummary,
          startTime,
          endTime,
          customerId,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async getAffiliate(_uid: string | number): Promise<BaseReturn<boolean>> {
    return this.returnGood<boolean>(this.getEmptyTimeProfile())(false)
  }
  override returnBad(timeProfile: TimeProfile, usage = limitHelper.getUsage()) {
    return (e: Error) => {
      const msg = describeBinanceError(e)
      return {
        status: StatusEnum.notok as StatusEnum.notok,
        reason: msg,
        data: null,
        usage,
        timeProfile: { ...timeProfile, outcomingTime: +new Date() },
      }
    }
  }

  /** Binance get balance
   * get user account info from binance and look for necessery balances
   *
   * @returns {Promise<BaseReturn<FreeAsset>>}
   */
  async getBalance(): Promise<BaseReturn<FreeAsset>> {
    if (this.futures) {
      return await this.futures_getBalance()
    }
    return await this.spot_getBalance()
  }

  async spot_getBalance(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<FreeAsset>> {
    if (!this.client) {
      return this.errorClient(timeProfile)
    }
    timeProfile =
      (await this.checkLimits(
        'getBalance',
        'request',
        this.isNewLimit ? 20 : 10,
        timeProfile,
      )) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .getAccountInformation()
      .then((accountInfo) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        const { balances } = accountInfo
        return this.returnGood<FreeAsset>(timeProfile)(
          balances.map((balance) => ({
            asset: balance.asset,
            free: parseFloat(`${balance.free}`),
            locked: parseFloat(`${balance.locked}`),
          })),
        )
      })
      .catch(
        this.handleBinanceErrors(
          this.spot_getBalance,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async futures_getBalance(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<FreeAsset>> {
    const client = this.usdm ? this.usdmClient : this.coinmClient
    if (!client) {
      return this.errorClient(timeProfile)
    }
    if (!this.futures) {
      return this.errorFutures(timeProfile)
    }
    timeProfile =
      (await this.checkLimits('getBalance', 'request', 5, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
      const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
      if (diff >= this.timeout) {
        Logger.error(
          `BINANCE Queue time is too long ${diff / 1000} futures_getBalance ${
            this.usdm ? 'usdm' : 'coinm'
          }`,
        )
        return this.returnBad(timeProfile)(new Error('Response timeout'))
      }
    }
    return client
      .getAccountInformation()
      .then(
        (
          accountInfo:
            FuturesAccountInformation | FuturesCoinMAccountInformation,
        ) => {
          timeProfile = this.endProfilerTime(timeProfile, 'exchange')
          return this.returnGood<FreeAsset>(timeProfile)(
            accountInfo.assets.map((balance: FuturesAccountAsset) =>
              futuresAssetBalance(balance),
            ),
          )
        },
      )
      .catch(
        this.handleBinanceErrors(
          this.futures_getBalance,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /**
   * Pooled collateral in USD for a USDⓈ-M account in Multi-Assets mode (see
   * {@link pooledMarginFromBinance}); `null` for spot, COIN-M and single-asset
   * USDⓈ-M accounts.
   *
   * One read. Callers ask only after their own per-coin check has come up
   * short.
   */
  async getMarginAvailableUsd(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<number | null>> {
    if (!this.usdm || !this.usdmClient) {
      return this.returnGood<number | null>(timeProfile)(null)
    }
    timeProfile =
      (await this.checkLimits('getBalance', 'request', 5, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.usdmClient
      .getAccountInformation()
      .then((accountInfo: FuturesAccountInformation) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.returnGood<number | null>(timeProfile)(
          pooledMarginFromBinance(accountInfo),
        )
      })
      .catch(
        this.handleBinanceErrors(
          this.getMarginAvailableUsd,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /** Open order abstract function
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
  async openOrder(order: {
    symbol: string
    side: OrderTypes
    quantity: number
    price: number
    newClientOrderId?: string
    type?: OrderTypeT
    reduceOnly?: boolean
    positionSide?: PositionSide
  }): Promise<BaseReturn<CommonOrder>> {
    if (this.futures) {
      return await this.futures_openOrder(order)
    }
    return await this.spot_openOrder(order)
  }

  async spot_openOrder(
    order: {
      symbol: string
      side: OrderTypes
      quantity: number
      price: number
      newClientOrderId?: string
      type?: 'LIMIT' | 'MARKET'
    },
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<CommonOrder>> {
    if (!this.client) {
      return this.errorClient(timeProfile)
    }
    timeProfile =
      (await this.checkLimits('openOrder', 'order', 1, timeProfile)) ||
      timeProfile
    const { symbol, side, quantity, price, newClientOrderId, type } = order
    let orderData:
      NewSpotOrderParams<'LIMIT', 'FULL'> | NewSpotOrderParams<'MARKET', 'FULL'>
    {
      orderData = {
        symbol,
        side,
        quantity,
        //@ts-ignore
        price: this.convertNumberToString(price),
        type: 'LIMIT',
        newClientOrderId,
        recvWindow: this.recvWindow,
        timeInForce: 'GTC',
      }
    }
    if (type && type === 'MARKET') {
      orderData = {
        symbol,
        side,
        quantity,
        type: 'MARKET',
        newClientOrderId,
      }
    }
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    // FULL rather than RESULT: it is the only Binance spot response that
    // carries `fills[]`, and each fill states the fee Binance actually took
    // (`commission` + `commissionAsset`). Binance charges the same request
    // weight for ACK, RESULT and FULL, so this observation is free — it was
    // simply never asked for. It covers every order that trades at placement;
    // an order that rests and fills later reports its commission on the user
    // data stream instead (`executionReport.n`/`N`), which is where main-app
    // picks it up, because neither `GET /api/v3/order` nor the futures order
    // endpoint returns a fee at all.
    return this.client
      .submitNewOrder({ ...orderData, newOrderRespType: 'FULL' })
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.convertOrder(res)
      })
      .then(this.returnGood(timeProfile))
      .catch(
        this.handleBinanceErrors(
          this.spot_openOrder,
          order,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async futures_openOrder(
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
    const client = this.usdm ? this.usdmClient : this.coinmClient
    if (!client) {
      return this.errorClient(timeProfile)
    }
    if (!this.futures) {
      return this.errorFutures(timeProfile)
    }
    timeProfile =
      (await this.checkLimits('openOrder', 'order', 1, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
      const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
      if (diff >= this.timeout) {
        Logger.error(
          `BINANCE Queue time is too long ${diff / 1000} futures_openOrder ${
            this.usdm ? 'usdm' : 'coinm'
          }`,
        )
        return this.returnBad(timeProfile)(new Error('Response timeout'))
      }
    }
    const {
      symbol,
      side,
      quantity,
      price,
      newClientOrderId,
      type,
      positionSide,
      reduceOnly,
    } = order
    let orderData: NewFuturesOrderParams<number> = {
      symbol,
      side,
      quantity,
      //@ts-ignore
      price: this.convertNumberToString(price),
      type: 'LIMIT',
      newClientOrderId,
      timeInForce: 'GTC',
    }
    if (type && type === 'MARKET') {
      orderData = {
        symbol,
        side,
        quantity,
        type: 'MARKET',
        newClientOrderId,
      }
    }
    if (
      typeof reduceOnly !== 'undefined' &&
      positionSide === PositionSide.BOTH
    ) {
      orderData.reduceOnly = `${!!reduceOnly}`
    }
    if (typeof positionSide !== 'undefined') {
      orderData.positionSide = positionSide
    }
    return client
      .submitNewOrder({ ...orderData, newOrderRespType: 'RESULT' })
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.futures_convertOrder(res)
      })
      .then(this.returnGood(timeProfile))
      .catch(
        this.handleBinanceErrors(
          this.futures_openOrder,
          order,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /** Get order abstract function
   * @param {object} data Order info
   * @param count
   * @param {string} data.symbol pair
   * @param {string} data.newClientOrderId order id
   * @return {Promise<BaseReturn<CommonOrder>>} Order data
   */
  async getOrder({
    symbol,
    newClientOrderId,
  }: {
    symbol: string
    newClientOrderId: string
  }): Promise<BaseReturn<CommonOrder>> {
    if (this.futures) {
      return await this.futures_getOrder({ symbol, newClientOrderId })
    }
    return await this.spot_getOrder({ symbol, newClientOrderId })
  }

  async spot_getOrder(
    data: {
      symbol: string
      newClientOrderId: string
    },
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<CommonOrder>> {
    if (!this.client) {
      return this.errorClient(timeProfile)
    }
    timeProfile =
      (await this.checkLimits(
        `getOrder-${data.newClientOrderId}@${data.symbol}`,
        'request',
        this.isNewLimit ? 4 : 2,
        timeProfile,
      )) || timeProfile
    const { symbol, newClientOrderId } = data
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .getOrder({
        symbol,
        origClientOrderId: newClientOrderId,
      })
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.convertOrder(res)
      })
      .then(this.returnGood(timeProfile))
      .catch(
        this.handleBinanceErrors(
          this.spot_getOrder,
          data,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async futures_getOrder(
    data: {
      symbol: string
      newClientOrderId: string
    },
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<CommonOrder>> {
    const client = this.usdm ? this.usdmClient : this.coinmClient
    if (!client) {
      return this.errorClient(timeProfile)
    }
    if (!this.futures) {
      return this.errorFutures(timeProfile)
    }
    timeProfile =
      (await this.checkLimits('getOrder', 'request', 1, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
      const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
      if (diff >= this.timeout) {
        Logger.error(
          `BINANCE Queue time is too long ${diff / 1000} futures_getOrder ${
            this.usdm ? 'usdm' : 'coinm'
          }`,
        )
        return this.returnBad(timeProfile)(new Error('Response timeout'))
      }
    }
    const { symbol, newClientOrderId } = data
    const input = {
      symbol,
      origClientOrderId: newClientOrderId,
      recvWindow: this.recvWindow,
    }
    return client
      .getOrder(input)
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.futures_convertOrder(res)
      })
      .then(this.returnGood(timeProfile))
      .catch(
        this.handleBinanceErrors(
          this.futures_getOrder,
          data,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /** Get latest price for a given pair
   * @param {string} symbol symbol to look for
   * @param count
   * @returns {Promise<BaseReturn<number>>} latest price
   */
  async latestPrice(symbol: string): Promise<BaseReturn<number>> {
    if (this.futures) {
      return await this.futures_latestPrice(symbol)
    }
    return await this.spot_latestPrice(symbol)
  }

  async spot_latestPrice(
    symbol: string,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<number>> {
    if (!this.client) {
      return this.errorClient(timeProfile)
    }
    timeProfile =
      (await this.checkLimits(
        'latestPrice',
        'request',
        this.isNewLimit ? 2 : 1,
        timeProfile,
      )) || timeProfile
    return this.client
      .getSymbolPriceTicker({
        symbol,
      })
      .then((price) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.returnGood<number>(timeProfile)(
          parseFloat(`${[price].flat()[0]?.price ?? '0'}`),
        )
      })
      .catch(
        this.handleBinanceErrors(
          this.spot_latestPrice,
          symbol,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async futures_latestPrice(
    symbol: string,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<number>> {
    const client = this.usdm ? this.usdmClient : this.coinmClient
    if (!client) {
      return this.errorClient(timeProfile)
    }
    if (!this.futures) {
      return this.errorFutures(timeProfile)
    }
    timeProfile =
      (await this.checkLimits(
        'latestPrice',
        'request',
        this.usdm ? 10 : 10,
        timeProfile,
      )) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
      const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
      if (diff >= this.timeout) {
        Logger.error(
          `BINANCE Queue time is too long ${diff / 1000} futures_latestPrice ${
            this.usdm ? 'usdm' : 'coinm'
          }`,
        )
        return this.returnBad(timeProfile)(new Error('Response timeout'))
      }
    }
    return client
      .getMarkPrice()
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        const find = [res].flat().find((r) => r.symbol === symbol)
        if (find) {
          return this.returnGood<number>(timeProfile)(+find.markPrice)
        }
        return this.returnGood<number>(timeProfile)(0)
      })
      .catch(
        this.handleBinanceErrors(
          this.futures_latestPrice,
          symbol,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /** Best bid / best ask for a pair from the venue's book ticker */
  async bookTicker(symbol: string): Promise<BaseReturn<BookTicker>> {
    if (this.futures) {
      return await this.futures_bookTicker(symbol)
    }
    return await this.spot_bookTicker(symbol)
  }

  async spot_bookTicker(
    symbol: string,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<BookTicker>> {
    if (!this.client) {
      return this.errorClient(timeProfile)
    }
    timeProfile =
      (await this.checkLimits(
        'bookTicker',
        'request',
        this.isNewLimit ? 2 : 1,
        timeProfile,
      )) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .getSymbolOrderBookTicker({ symbol })
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        const row = [res].flat().find((r) => r?.symbol === symbol)
        const book = toBookTicker(row?.bidPrice, row?.askPrice)
        if (!book) {
          return this.returnBad(timeProfile)(noBookTicker(symbol))
        }
        return this.returnGood<BookTicker>(timeProfile)(book)
      })
      .catch(
        this.handleBinanceErrors(
          this.spot_bookTicker,
          symbol,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async futures_bookTicker(
    symbol: string,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<BookTicker>> {
    const client = this.usdm ? this.usdmClient : this.coinmClient
    if (!client) {
      return this.errorClient(timeProfile)
    }
    if (!this.futures) {
      return this.errorFutures(timeProfile)
    }
    timeProfile =
      (await this.checkLimits('bookTicker', 'request', 2, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
      const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
      if (diff >= this.timeout) {
        Logger.error(
          `BINANCE Queue time is too long ${diff / 1000} futures_bookTicker ${
            this.usdm ? 'usdm' : 'coinm'
          }`,
        )
        return this.returnBad(timeProfile)(new Error('Response timeout'))
      }
    }
    return client
      .getSymbolOrderBookTicker({ symbol })
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        // USDⓈ-M answers one object, COIN-M an array.
        const row = [res].flat().find((r) => r?.symbol === symbol)
        const book = toBookTicker(row?.bidPrice, row?.askPrice)
        if (!book) {
          return this.returnBad(timeProfile)(noBookTicker(symbol))
        }
        return this.returnGood<BookTicker>(timeProfile)(book)
      })
      .catch(
        this.handleBinanceErrors(
          this.futures_bookTicker,
          symbol,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /** Cancel order
   * @param {object} order Order info
   * @param count
   * @param {string} order.symbol pair
   * @param {string} order.newClientOrderId order id
   * @return {Promise<BaseReturn<CommonOrder>>} Order data
   */
  async cancelOrder({
    symbol,
    newClientOrderId,
  }: {
    symbol: string
    newClientOrderId?: string
  }): Promise<BaseReturn<CommonOrder>> {
    if (this.futures) {
      return await this.futures_cancelOrder({ symbol, newClientOrderId })
    }
    return await this.spot_cancelOrder({ symbol, newClientOrderId })
  }

  async spot_cancelOrder(
    order: {
      symbol: string
      newClientOrderId: string
    },
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<CommonOrder>> {
    if (!this.client) {
      return this.errorClient(timeProfile)
    }
    timeProfile =
      (await this.checkLimits(
        `cancelOrder-${order.newClientOrderId}@${order.symbol}`,
        'request',
        1,
        timeProfile,
      )) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    const { symbol, newClientOrderId } = order
    return this.client
      .cancelOrder({
        symbol,
        origClientOrderId: newClientOrderId,
      })
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.convertOrder({
          ...res,
          isWorking: false,
          time: -1,
          updateTime: -1,
          status: 'CANCELED',
          timeInForce: 'GTC',
          stopPrice: '',
          icebergQty: '',
          origQuoteOrderQty: '',
        })
      })
      .then(this.returnGood(timeProfile))
      .catch(
        this.handleBinanceErrors(
          this.spot_cancelOrder,
          order,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async cancelOrderByOrderIdAndSymbol(order: {
    symbol: string
    orderId: string
  }): Promise<BaseReturn<CommonOrder>> {
    if (this.futures) {
      return await this.futures_cancelOrderByOrderIdAndSymbol(order)
    }
    return await this.spot_cancelOrderByOrderIdAndSymbol(order)
  }

  async spot_cancelOrderByOrderIdAndSymbol(
    order: { symbol: string; orderId: string },
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<CommonOrder>> {
    if (!this.client) {
      return this.errorClient(timeProfile)
    }
    timeProfile =
      (await this.checkLimits(
        `cancelOrder-${order.orderId}@${order.symbol}`,
        'request',
        1,
        timeProfile,
      )) || timeProfile
    const { symbol, orderId } = order

    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .cancelOrder({
        symbol,
        // Sent as the caller's string, NOT `+orderId`: a venue order id above 2^53
        // does not survive a JS number round trip, so the `+` addressed a different
        // order than the one we were asked to cancel (spec 004 §4.7). The SDK
        // serialises the param into the query string either way, and the id-format
        // check that would reject a string is already disabled in
        // `binance-custom` (`validateOrderId`).
        orderId: orderId as unknown as number,
      })
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.convertOrder({
          ...res,
          isWorking: false,
          time: -1,
          updateTime: -1,
          status: 'CANCELED',
          timeInForce: 'GTC',
          stopPrice: '',
          icebergQty: '',
          origQuoteOrderQty: '',
        })
      })
      .then(this.returnGood(timeProfile))
      .catch(
        this.handleBinanceErrors(
          this.cancelOrderByOrderIdAndSymbol,
          order,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async futures_cancelOrderByOrderIdAndSymbol(
    order: { symbol: string; orderId: string },
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<CommonOrder>> {
    const client = this.usdm ? this.usdmClient : this.coinmClient
    if (!client) {
      return this.errorClient(timeProfile)
    }
    if (!this.futures) {
      return this.errorFutures(timeProfile)
    }
    timeProfile =
      (await this.checkLimits('cancelOrder', 'request', 1, timeProfile)) ||
      timeProfile
    const { symbol, orderId } = order
    const input = {
      symbol,
      // See the note in `cancelOrderByOrderIdAndSymbol` — the caller's id goes to
      // the venue verbatim so a >2^53 futures id is not rounded onto another order.
      orderId: orderId as unknown as number,
      recvWindow: this.recvWindow,
    }
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
      const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
      if (diff >= this.timeout) {
        Logger.error(
          `BINANCE Queue time is too long ${diff / 1000} futures_cancelOrderByOrderIdAndSymbol ${
            this.usdm ? 'usdm' : 'coinm'
          }`,
        )
        return this.returnBad(timeProfile)(new Error('Response timeout'))
      }
    }
    return client
      .cancelOrder(input)
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.futures_convertOrder({ ...res, avgPrice: '' })
      })
      .then(this.returnGood(timeProfile))
      .catch(
        this.handleBinanceErrors(
          this.futures_cancelOrder,
          order,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async futures_cancelOrder(
    order: {
      symbol: string
      newClientOrderId: string
    },
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<CommonOrder>> {
    const client = this.usdm ? this.usdmClient : this.coinmClient
    if (!client) {
      return this.errorClient(timeProfile)
    }
    if (!this.futures) {
      return this.errorFutures(timeProfile)
    }
    timeProfile =
      (await this.checkLimits('cancelOrder', 'request', 1, timeProfile)) ||
      timeProfile
    const { symbol, newClientOrderId } = order
    const input = {
      symbol,
      origClientOrderId: newClientOrderId,
      recvWindow: this.recvWindow,
    }
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
      const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
      if (diff >= this.timeout) {
        Logger.error(
          `BINANCE Queue time is too long ${diff / 1000} futures_cancelOrder ${
            this.usdm ? 'usdm' : 'coinm'
          }`,
        )
        return this.returnBad(timeProfile)(new Error('Response timeout'))
      }
    }
    return client
      .cancelOrder(input)
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.futures_convertOrder({ ...res, avgPrice: '' })
      })
      .then(this.returnGood(timeProfile))
      .catch(
        this.handleBinanceErrors(
          this.futures_cancelOrder,
          order,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /** Cancel all orders
   * @param {object} data Order info
   * @param count
   * @param {string} data.symbol pair
   * @return {Promise<BaseReturn<CommonOrder[]>>} Order data
   */
  async cancelAllOrders(
    data: { symbol: string },
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<CommonOrder[]>> {
    if (!this.client) {
      return this.errorClient(timeProfile)
    }
    timeProfile =
      (await this.checkLimits('cancelAllOrders', 'request', 1, timeProfile)) ||
      timeProfile
    const { symbol } = data
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .cancelAllSymbolOrders({
        symbol,
      })
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return res.map((o) =>
          this.convertOrder({
            ...o,
            isWorking: false,
            time: -1,
            updateTime: -1,
            status: 'CANCELED',
            timeInForce: 'GTC',
            stopPrice: '',
            icebergQty: '',
            origQuoteOrderQty: '',
          }),
        )
      })
      .then(this.returnGood(timeProfile))
      .catch(
        this.handleBinanceErrors(
          this.cancelAllOrders,
          data,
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
    if (this.futures) {
      return await this.futures_getExchangeInfo(symbol)
    }
    return await this.spot_getExchangeInfo(symbol)
  }

  async spot_getExchangeInfo(
    symbol: string,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<ExchangeInfo>> {
    if (!this.client) {
      return this.errorClient(timeProfile)
    }
    timeProfile =
      (await this.checkLimits(
        'getExchangeInfo',
        'request',
        this.isNewLimit ? 20 : 10,
        timeProfile,
      )) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .getExchangeInfo()
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        const find = res.symbols.find(
          (symbolInfo) => symbolInfo.symbol === symbol,
        )
        const baseAssetLot = find?.filters.find(
          (filt) => filt.filterType === 'LOT_SIZE',
        )
        const quoteAssetFilter = find?.filters.find(
          (filt) =>
            filt.filterType === 'NOTIONAL' ||
            //@ts-ignore
            filt.filterType === 'MIN_NOTIONAL',
        )
        const orderFilter = find?.filters.find(
          (filt) => filt.filterType === 'MAX_NUM_ORDERS',
        )
        const priceFilter = find?.filters.find(
          (filt) => filt.filterType === 'PRICE_FILTER',
        )
        const marketFilter = find?.filters.find(
          (filt) => filt.filterType === 'MARKET_LOT_SIZE',
        )
        const baseAsset = {
          minAmount: parseFloat(`${baseAssetLot.minQty}`),
          step: parseFloat(`${baseAssetLot.stepSize}`),
          maxAmount: parseFloat(`${baseAssetLot.maxQty}`),
          name: find?.baseAsset || '',
          maxMarketAmount: parseFloat(
            `${marketFilter?.maxQty || baseAssetLot?.stepSize || '0'}`,
          ),
        }
        const quoteAsset = {
          minAmount: parseFloat(`${quoteAssetFilter.minNotional}`),
          name: find?.quoteAsset || '',
        }
        const maxOrders = orderFilter.maxNumOrders
        return this.returnGood<ExchangeInfo>(timeProfile)({
          quoteAsset,
          baseAsset,
          maxOrders,
          priceAssetPrecision: this.getPricePrecision(
            `${priceFilter?.tickSize || '0.1'}`,
          ),
          priceMultiplier: binanceSpotPriceMultiplier(find?.filters),
        })
      })
      .catch(
        this.handleBinanceErrors(
          this.spot_getExchangeInfo,
          symbol,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async futures_getExchangeInfo(
    symbol: string,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<ExchangeInfo>> {
    const client = this.usdm ? this.usdmClient : this.coinmClient
    if (!this.client) {
      return this.errorClient(timeProfile)
    }
    if (!this.futures) {
      return this.errorFutures(timeProfile)
    }
    timeProfile =
      (await this.checkLimits('getExchangeInfo', 'request', 1, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
      const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
      if (diff >= this.timeout) {
        Logger.error(
          `BINANCE Queue time is too long ${diff / 1000} futures_getExchangeInfo ${
            this.usdm ? 'usdm' : 'coinm'
          }`,
        )
        return this.returnBad(timeProfile)(new Error('Response timeout'))
      }
    }
    return client
      .getExchangeInfo()
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        const find = res.symbols.find(
          (symbolInfo) => symbolInfo.symbol === symbol,
        )
        const baseAssetLot = find?.filters.find(
          (filt) => filt.filterType === 'LOT_SIZE',
        )
        const quoteAssetFilter = find?.filters.find(
          (filt) =>
            //@ts-ignore
            filt.filterType === 'NOTIONAL' ||
            filt.filterType === 'MIN_NOTIONAL',
        )
        const orderFilter = find?.filters.find(
          (filt) => filt.filterType === 'MAX_NUM_ORDERS',
        )
        const priceFilter = find?.filters.find(
          (filt) => filt.filterType === 'PRICE_FILTER',
        )
        const multiplierFilter = find?.filters.find(
          (filt) => filt.filterType === 'PERCENT_PRICE',
        )
        const marketFilter = find?.filters.find(
          (filt) => filt.filterType === 'MARKET_LOT_SIZE',
        )
        const baseAsset = {
          minAmount: this.usdm ? parseFloat(`${baseAssetLot.minQty}`) : 0,
          step: this.usdm
            ? parseFloat(`${baseAssetLot.stepSize}`)
            : //@ts-ignore
              Number(`1e-${+(find.equalQtyPrecision ?? '1')}`),
          maxAmount: parseFloat(`${baseAssetLot.maxQty}`),
          name: find?.baseAsset || '',
          maxMarketAmount: parseFloat(
            `${marketFilter?.maxQty || baseAssetLot?.stepSize || '0'}`,
          ),
        }
        const quoteAsset = {
          minAmount: this.usdm
            ? parseFloat(
                quoteAssetFilter?.notional ??
                  //@ts-ignore
                  quoteAssetFilter?.minNotional ??
                  '0',
              )
            : +(find.contractSize ?? '1'),
          name: find?.quoteAsset || '',
        }
        //@ts-ignore
        const maxOrders = orderFilter.limit ?? orderFilter.maxNumOrders
        return this.returnGood<ExchangeInfo>(timeProfile)({
          quoteAsset,
          baseAsset,
          maxOrders,
          priceAssetPrecision: this.getPricePrecision(
            `${priceFilter?.tickSize || '0.1'}`,
          ),
          priceMultiplier: multiplierFilter
            ? {
                up: parseFloat(`${multiplierFilter.multiplierUp || '2'}`),
                down: parseFloat(`${multiplierFilter.multiplierDown || '0'}`),
                decimals: parseFloat(
                  `${multiplierFilter.multiplierDecimal || 8}`,
                ),
              }
            : undefined,
        })
      })
      .catch(
        this.handleBinanceErrors(
          this.futures_getExchangeInfo,
          symbol,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /** Get exchange info for all pairs
   * @return {Promise<BaseReturn<(ExchangeInfo & {pair: string})[]>>} Exchange info about all pair
   */
  async getAllExchangeInfo(): Promise<
    BaseReturn<(ExchangeInfo & { pair: string })[]>
  > {
    if (this.futures) {
      return await this.futures_getAllExchangeInfo()
    }
    return await this.spot_getAllExchangeInfo()
  }

  async spot_getAllExchangeInfo(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<(ExchangeInfo & { pair: string })[]>> {
    if (!this.client) {
      return this.errorClient(timeProfile)
    }
    timeProfile =
      (await this.checkLimits(
        'getAllExchangeInfo',
        'request',
        this.isNewLimit ? 20 : 10,
        timeProfile,
      )) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .getExchangeInfo()
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.returnGood<(ExchangeInfo & { pair: string })[]>(
          timeProfile,
        )(
          res.symbols
            .filter(
              (pair) => pair.isSpotTradingAllowed && pair.status === 'TRADING',
            )
            .map((pair) => {
              const baseAssetLot = pair.filters.find(
                (filt) => filt.filterType === 'LOT_SIZE',
              )
              const quoteAssetFilter = pair.filters.find(
                (filt) =>
                  //@ts-ignore
                  filt.filterType === 'NOTIONAL' ||
                  //@ts-ignore
                  filt.filterType === 'MIN_NOTIONAL',
              )
              const orderFilter = pair.filters.find(
                (filt) => filt.filterType === 'MAX_NUM_ORDERS',
              )
              const priceFilter = pair.filters.find(
                (filt) => filt.filterType === 'PRICE_FILTER',
              )
              const marketFilter = pair.filters.find(
                (filt) => filt.filterType === 'MARKET_LOT_SIZE',
              )
              const baseAsset = {
                minAmount: parseFloat(`${baseAssetLot?.minQty || '0'}`),

                step: parseFloat(`${baseAssetLot?.stepSize || '0'}`),

                maxAmount: parseFloat(`${baseAssetLot?.maxQty || '0'}`),
                name: pair.baseAsset,
                maxMarketAmount: parseFloat(
                  `${marketFilter?.maxQty || baseAssetLot?.stepSize || '0'}`,
                ),
              }
              const quoteAsset = {
                minAmount: parseFloat(
                  `${quoteAssetFilter?.minNotional || '0'}`,
                ),
                name: pair.quoteAsset,
              }
              const maxOrders = orderFilter?.maxNumOrders || 200
              return {
                pair: pair.symbol,
                quoteAsset,
                baseAsset,
                maxOrders,
                priceAssetPrecision: this.getPricePrecision(
                  `${priceFilter?.tickSize || '0.1'}`,
                ),
                priceMultiplier: binanceSpotPriceMultiplier(pair.filters),
              }
            }),
        )
      })
      .catch(
        this.handleBinanceErrors(
          this.spot_getAllExchangeInfo,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async futures_getAllExchangeInfo(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<(ExchangeInfo & { pair: string })[]>> {
    const client = this.usdm ? this.usdmClient : this.coinmClient
    if (!client) {
      return this.errorClient(timeProfile)
    }
    if (!this.futures) {
      return this.errorFutures(timeProfile)
    }
    timeProfile =
      (await this.checkLimits(
        'getAllExchangeInfo',
        'request',
        1,
        timeProfile,
      )) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
      const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
      if (diff >= this.timeout) {
        Logger.error(
          `BINANCE Queue time is too long ${diff / 1000} futures_getAllExchangeInfo ${
            this.usdm ? 'usdm' : 'coinm'
          }`,
        )
        return this.returnBad(timeProfile)(new Error('Response timeout'))
      }
    }
    return client
      .getExchangeInfo()
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.returnGood<(ExchangeInfo & { pair: string })[]>(
          timeProfile,
        )(
          res.symbols
            .filter(
              (pair) =>
                //@ts-ignore
                pair.contractStatus === 'TRADING' || pair.status === 'TRADING',
            )
            .map((pair) => {
              const baseAssetLot = pair.filters.find(
                (filt) => filt.filterType === 'LOT_SIZE',
              )
              const quoteAssetFilter = pair.filters.find(
                (filt) =>
                  //@ts-ignore
                  filt.filterType === 'NOTIONAL' ||
                  filt.filterType === 'MIN_NOTIONAL',
              )
              const orderFilter = pair.filters.find(
                (filt) => filt.filterType === 'MAX_NUM_ORDERS',
              )
              const priceFilter = pair.filters.find(
                (filt) => filt.filterType === 'PRICE_FILTER',
              )
              const multiplierFilter = pair.filters.find(
                (filt) => filt.filterType === 'PERCENT_PRICE',
              )
              const marketFilter = pair.filters.find(
                (filt) => filt.filterType === 'MARKET_LOT_SIZE',
              )
              const baseAsset = {
                minAmount: this.usdm
                  ? parseFloat(`${baseAssetLot?.minQty || '0'}`)
                  : 0,

                step: this.usdm
                  ? parseFloat(`${baseAssetLot?.stepSize || '0'}`)
                  : //@ts-ignore
                    Number(`1e-${+(pair.equalQtyPrecision ?? '1')}`),

                maxAmount: parseFloat(`${baseAssetLot?.maxQty || '0'}`),
                name: pair.baseAsset,
                maxMarketAmount: parseFloat(
                  `${marketFilter?.maxQty || baseAssetLot?.stepSize || '0'}`,
                ),
              }
              const quoteAsset = {
                minAmount: this.usdm
                  ? parseFloat(
                      quoteAssetFilter?.notional ??
                        //@ts-ignore
                        quoteAssetFilter?.minNotional ??
                        '0',
                    )
                  : +(pair.contractSize ?? '1'),
                name: pair.quoteAsset,
              }
              const maxOrders =
                //@ts-ignore
                orderFilter?.limit ?? orderFilter?.maxNumOrders ?? 0
              return {
                pair: pair.symbol,
                quoteAsset,
                baseAsset,
                maxOrders,
                // USDⓈ-M is the only Binance market carrying TradFi-Perps (RWA);
                // COIN-M is inverse crypto. `underlyingType`/`underlyingSubType`
                // are on the fapi symbol but not on the SDK's typed shape.
                assetClass: this.usdm
                  ? binanceFuturesAssetClass(
                      //@ts-ignore
                      pair.underlyingType,
                      //@ts-ignore
                      pair.underlyingSubType,
                    )
                  : undefined,
                priceAssetPrecision: this.getPricePrecision(
                  `${priceFilter?.tickSize || '0.1'}`,
                ),
                // Quarterly contracts; perpetuals carry a placeholder date.
                deliveryTime: binanceDeliveryTime(
                  pair.contractType,
                  pair.deliveryDate,
                ),
                priceMultiplier: multiplierFilter
                  ? {
                      up: parseFloat(`${multiplierFilter.multiplierUp || '2'}`),
                      down: parseFloat(
                        `${multiplierFilter.multiplierDown || '0'}`,
                      ),
                      decimals: parseFloat(
                        `${multiplierFilter.multiplierDecimal || 8}`,
                      ),
                    }
                  : undefined,
              }
            }),
        )
      })
      .catch(
        this.handleBinanceErrors(
          this.futures_getAllExchangeInfo,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /** Get all open orders for given pair
   * @param {string} symbol symbol to look for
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
  ): Promise<BaseReturn<CommonOrder[]> | BaseReturn<number>> {
    if (this.futures) {
      return await this.futures_getAllOpenOrders(symbol, returnOrders)
    }
    return await this.spot_getAllOpenOrders(symbol, returnOrders)
  }

  async spot_getAllOpenOrders(symbol?: string): Promise<BaseReturn<number>>
  async spot_getAllOpenOrders(
    symbol?: string,
    returnOrders?: boolean,
  ): Promise<BaseReturn<CommonOrder[]>>
  async spot_getAllOpenOrders(
    symbol?: string,
    returnOrders = false,
    timeProfile = this.getEmptyTimeProfile(),
  ) {
    if (!this.client) {
      return this.errorClient(timeProfile)
    }
    timeProfile =
      (await this.checkLimits(
        'getAllOpenOrders',
        'request',
        // Official Binance spot weight: 6 (new) / 3 (old) with a symbol,
        // 80 (new) / 40 (old) without. US stays on the old scheme.
        symbol ? (this.isNewLimit ? 6 : 3) : this.isNewLimit ? 80 : 40,
        timeProfile,
      )) || timeProfile
    const input: { symbol?: string; recvWindow: number } = {
      symbol,
      recvWindow: this.recvWindow,
    }
    if (!symbol) {
      delete input.symbol
    }
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return (
      this.domain === ExchangeDomain.us
        ? this.client.getPrivate('/api/v3/openOrders', input)
        : this.client.getOpenOrders(input)
    )
      .then((orders: SpotOrder[]) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return {
          timeProfile,
          usage: limitHelper.getUsage(),
          status: StatusEnum.ok as StatusEnum.ok,
          data: returnOrders
            ? orders
                .filter((order) =>
                  ['NEW', 'PARTIALLY_FILLED'].includes(order.status),
                )
                .map((o) => this.convertOrder(o))
            : orders
                .map((order) =>
                  ['NEW', 'PARTIALLY_FILLED'].includes(order.status),
                )
                .filter((o) => o).length,
        }
      })
      .catch(
        this.handleBinanceErrors(
          this.spot_getAllOpenOrders,
          symbol,
          returnOrders,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async futures_getAllOpenOrders(symbol?: string): Promise<BaseReturn<number>>
  async futures_getAllOpenOrders(
    symbol?: string,
    returnOrders?: boolean,
  ): Promise<BaseReturn<CommonOrder[]>>
  async futures_getAllOpenOrders(
    symbol?: string,
    returnOrders = false,
    timeProfile = this.getEmptyTimeProfile(),
  ) {
    const client = this.usdm ? this.usdmClient : this.coinmClient
    if (!client) {
      return this.errorClient(timeProfile)
    }
    if (!this.futures) {
      return this.errorFutures(timeProfile)
    }
    timeProfile =
      (await this.checkLimits(
        'getAllOpenOrders',
        'request',
        this.usdm ? 5 : 20,
        timeProfile,
      )) || timeProfile
    const input: { symbol?: string; recvWindow: number } = {
      symbol,
      recvWindow: this.recvWindow,
    }
    if (!symbol) {
      delete input.symbol
    }
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
      const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
      if (diff >= this.timeout) {
        Logger.error(
          `BINANCE Queue time is too long ${diff / 1000} futures_getAllOpenOrders ${
            this.usdm ? 'usdm' : 'coinm'
          }`,
        )
        return this.returnBad(timeProfile)(new Error('Response timeout'))
      }
    }
    return client
      .getAllOpenOrders(input)
      .then((orders) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return {
          timeProfile,
          usage: limitHelper.getUsage(),
          status: StatusEnum.ok as StatusEnum.ok,
          data: returnOrders
            ? orders
                .filter((order) =>
                  ['NEW', 'PARTIALLY_FILLED'].includes(order.status),
                )
                .map((o) => this.futures_convertOrder(o))
            : orders
                .map((order) =>
                  ['NEW', 'PARTIALLY_FILLED'].includes(order.status),
                )
                .filter((o) => o).length,
        }
      })
      .catch(
        this.handleBinanceErrors(
          this.futures_getAllOpenOrders,
          symbol,
          returnOrders,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /** Get user fee for given pair
   * @param {string} symbol symbol to look for
   * @param count
   * @return {Promise<BaseReturn<{maker: number, taker: number}>>} maker and taker fee for given symbol
   */
  async getUserFees(symbol: string): Promise<BaseReturn<UserFee>> {
    if (this.futures) {
      return await this.futures_getUserFees(symbol)
    }
    return await this.spot_getUserFees(symbol)
  }

  async spot_getUserFees(
    symbol: string,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<{ maker: number; taker: number }>> {
    if (!this.client) {
      return this.errorClient(timeProfile)
    }
    timeProfile =
      (await this.checkLimits('getUserFees', 'request', 1, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return (
      this.domain === ExchangeDomain.us
        ? this.client.getPrivate('/sapi/v1/asset/query/trading-fee', { symbol })
        : this.client.getTradeFee()
    )
      .then((fees: SymbolTradeFee[]) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        let find = false
        let maker = 0
        let taker = 0
        fees.map((fee) => {
          if (fee.symbol === symbol) {
            find = true
            maker = +fee.makerCommission
            taker = +fee.takerCommission
          }
        })
        if (find) {
          return this.returnGood<{ maker: number; taker: number }>(timeProfile)(
            {
              maker,
              taker,
            },
          )
        }
        return this.returnBad(timeProfile)(new Error('Symbol not found'))
      })
      .catch(
        this.handleBinanceErrors(
          this.spot_getUserFees,
          symbol,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async futures_getUserFees(
    symbol: string,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<{ maker: number; taker: number }>> {
    const client = this.usdm ? this.usdmClient : this.coinmClient
    if (!client) {
      return this.errorClient(timeProfile)
    }
    if (!this.futures) {
      return this.errorFutures(timeProfile)
    }
    timeProfile =
      (await this.checkLimits('getUserFees', 'request', 20, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
      const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
      if (diff >= this.timeout) {
        Logger.error(
          `BINANCE Queue time is too long ${diff / 1000} futures_getUserFees ${
            this.usdm ? 'usdm' : 'coinm'
          }`,
        )
        return this.returnBad(timeProfile)(new Error('Response timeout'))
      }
    }
    return client
      .getAccountCommissionRate({ symbol })
      .then(
        (fee?: {
          symbol: string
          makerCommissionRate: string
          takerCommissionRate: string
        }) => {
          timeProfile = this.endProfilerTime(timeProfile, 'exchange')
          if (fee) {
            const maker = +fee.makerCommissionRate
            const taker = +fee.takerCommissionRate
            return this.returnGood<{ maker: number; taker: number }>(
              timeProfile,
            )({
              maker,
              taker,
            })
          }
          return this.returnBad(timeProfile)(new Error('Symbol not found'))
        },
      )
      .catch(
        this.handleBinanceErrors(
          this.futures_getUserFees,
          symbol,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /** Get user fee for all pairs
   * @return {Promise<BaseReturn<{maker: number, taker: number, pair: string}[]>>} maker and taker fee all pairs
   */
  async getAllUserFees(): Promise<BaseReturn<(UserFee & { pair: string })[]>> {
    if (this.futures) {
      return await this.futures_getAllUserFees()
    }
    return await this.spot_getAllUserFees()
  }

  async spot_getAllUserFees(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<(UserFee & { pair: string })[]>> {
    if (!this.client) {
      return this.errorClient(timeProfile)
    }
    timeProfile =
      (await this.checkLimits('getAllUserFees', 'request', 1, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return (
      this.domain === ExchangeDomain.us
        ? this.client.getPrivate('/sapi/v1/asset/query/trading-fee', {})
        : this.client.getTradeFee()
    )
      .then((fees: SymbolTradeFee[]) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.returnGood<(UserFee & { pair: string })[]>(timeProfile)(
          fees.map((fee) => ({
            pair: fee.symbol,
            maker: +fee.makerCommission,
            taker: +fee.takerCommission,
          })),
        )
      })
      .catch(
        this.handleBinanceErrors(
          this.spot_getAllUserFees,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async futures_getAllUserFees(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<(UserFee & { pair: string })[]>> {
    const client = this.usdm ? this.usdmClient : this.coinmClient
    if (!client) {
      return this.errorClient(timeProfile)
    }
    if (!this.futures) {
      return this.errorFutures(timeProfile)
    }
    const pairs = await this.futures_getAllExchangeInfo()
    if (pairs.status === StatusEnum.notok) {
      return pairs
    }
    if (pairs.data.length === 0) {
      return this.returnBad(pairs.timeProfile)(
        new Error('No trading pairs found'),
      )
    }
    const fee = await this.futures_getUserFees(pairs.data[0]?.pair ?? 'BTCUSDT')
    if (fee.status === StatusEnum.notok) {
      return fee
    }
    const result = pairs.data.map((p) => ({
      pair: p.pair,
      maker: fee.data.maker,
      taker: fee.data.taker,
    }))
    return this.returnGood<(UserFee & { pair: string })[]>(fee.timeProfile)(
      result,
    )
  }

  /**
   * Get candles data
   */
  async getCandles(
    symbol: string,
    interval: ExchangeIntervals,
    from?: number,
    to?: number,
    count?: number,
  ): Promise<BaseReturn<CandleResponse[]>> {
    if (this.futures) {
      return await this.futures_getCandles(symbol, interval, from, to, count)
    }
    return await this.spot_getCandles(symbol, interval, from, to, count)
  }

  async spot_getCandles(
    symbol: string,
    interval: ExchangeIntervals,
    from?: number,
    to?: number,
    countData?: number,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<CandleResponse[]>> {
    if (!this.client) {
      return this.errorClient(timeProfile)
    }
    // A range read with no explicit count walks the venue until the window is
    // covered. Without this the single call below returns one page — the
    // OLDEST 1000 bars, because `/api/v3/klines` anchors at `startTime` — for
    // any range, silently (bug #923, spec 024).
    //
    // `from`/`to` are typed `number` and are NOT numbers at runtime (spec 023
    // §2.1: `@Query` with no transforming pipe). Nothing here used to ADD to
    // them, which is why this adapter never had #921's concatenation; the
    // pager does, so they are coerced into locals. Locals, not reassignment:
    // the single-call path below keeps passing exactly what it passes today.
    const fromMs = from == null ? from : +from
    const toMs = to == null ? to : +to
    const step = timeIntervalMap[interval]
    if (fromMs && toMs && !countData && step > 0 && toMs > fromMs) {
      try {
        const candles = await pageCandleRange({
          from: fromMs,
          to: toMs,
          step,
          pageSize: SPOT_CANDLE_PAGE_SIZE,
          fetchPage: async (start, end, limit) => {
            timeProfile =
              (await this.checkLimits(
                'getCandles',
                'request',
                this.isNewLimit ? 2 : 1,
                timeProfile,
              )) || timeProfile
            timeProfile = this.startProfilerTime(timeProfile, 'exchange')
            const res = await this.client.getKlines({
              symbol,
              interval,
              startTime: start,
              endTime: end,
              limit,
            })
            timeProfile = this.endProfilerTime(timeProfile, 'exchange')
            return res.map((k) => ({
              open: `${k[1]}`,
              close: `${k[4]}`,
              high: `${k[2]}`,
              low: `${k[3]}`,
              time: k[0],
              volume: `${k[5]}`,
            }))
          },
        })
        return this.returnGood<CandleResponse[]>(timeProfile)(candles)
      } catch (e) {
        return this.handleBinanceErrors(
          this.spot_getCandles,
          symbol,
          interval,
          from,
          to,
          countData,
          this.endProfilerTime(timeProfile, 'exchange'),
        )(e)
      }
    }
    timeProfile =
      (await this.checkLimits(
        'getCandles',
        'request',
        this.isNewLimit ? 2 : 1,
        timeProfile,
      )) || timeProfile
    const options: KlinesParams = {
      symbol,
      interval,
    }
    if (from) {
      options.startTime = from
    }
    if (to) {
      options.endTime = to
    }
    if (countData) {
      options.limit = countData
    } else if (!countData) {
      options.limit = 1000
    }
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .getKlines(options)
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.returnGood<CandleResponse[]>(timeProfile)(
          res.map((k) => ({
            open: `${k[1]}`,
            close: `${k[4]}`,
            high: `${k[2]}`,
            low: `${k[3]}`,
            time: k[0],
            volume: `${k[5]}`,
          })),
        )
      })
      .catch(
        this.handleBinanceErrors(
          this.spot_getCandles,
          symbol,
          interval,
          from,
          to,
          countData,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async futures_getCandles(
    symbol: string,
    interval: ExchangeIntervals,
    from?: number,
    to?: number,
    countData?: number,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<CandleResponse[]>> {
    const client = this.usdm ? this.usdmClient : this.coinmClient
    if (!client) {
      return this.errorClient(timeProfile)
    }

    const options: KlinesParams = {
      symbol,
      interval,
    }
    if (from) {
      options.startTime = +from
    }
    if (to) {
      options.endTime = +to
    }
    if (countData) {
      options.limit = countData
    } else if (!countData) {
      options.limit = 1000
    }
    const limit = countData
      ? countData < 100
        ? 1
        : countData >= 100 && countData < 500
          ? 2
          : countData >= 500 && countData < 1000
            ? 5
            : 10
      : 5
    // A range read with no explicit count walks the venue until the window is
    // covered — one call returns the OLDEST page and nothing says so (bug
    // #923, spec 024).
    // `from`/`to` are query strings at runtime (spec 023 §2.1) and the pager
    // is the first code here to ADD to them; the rest of this method already
    // coerces with unary `+` at each use, as it always has.
    const fromMs = from == null ? from : +from
    const toMs = to == null ? to : +to
    const step = timeIntervalMap[interval]
    // COIN-M has ALWAYS walked a window wider than 200 days rather than
    // serving one page of `countData` — but in a loop of its own that asked
    // `this.client`, the SPOT `MainClient` (:224), instead of the `client`
    // resolved above for the market. `api.binance.com` does not list
    // `BTCUSD_PERP`, so every chunk came back `-1121 Invalid symbol`, the
    // `.catch` resolved a `BaseReturn` into a `for` body where nothing read
    // it, and the method reported the empty accumulator as `status: OK`
    // (bug #925, spec 026). Routing that window through the same pager keeps
    // the branch's intent and fixes all three: the right client, chunks by BAR
    // COUNT instead of a flat 200 days (a 200-day `1h` chunk is 4800 bars
    // against a 1500-row cap), and a throw that reaches `handleBinanceErrors`.
    // The 200-day trigger is deliberately unchanged, so a narrower COIN-M
    // window still takes the single call below exactly as it does today, and
    // `binanceUsdm`/spot never satisfy `this.coinm` at all.
    const coinmWideRange =
      this.coinm &&
      !!fromMs &&
      !!toMs &&
      toMs - fromMs > 200 * 24 * 60 * 60 * 1000
    if (
      fromMs &&
      toMs &&
      step > 0 &&
      toMs > fromMs &&
      (!countData || coinmWideRange)
    ) {
      try {
        const candles = await pageCandleRange({
          from: fromMs,
          to: toMs,
          step,
          pageSize: FUTURES_CANDLE_PAGE_SIZE,
          fetchPage: async (start, end, pageLimit) => {
            timeProfile =
              (await this.checkLimits(
                'futures_getCandles',
                'request',
                limit,
                timeProfile,
              )) || timeProfile
            timeProfile = this.startProfilerTime(timeProfile, 'exchange')
            // The bail-out the COIN-M loop carried: once the rate-limit queue
            // has already eaten the whole timeout, the request is pointless.
            // Scoped to the window that loop owned so the paths #923 added
            // keep the behaviour they shipped with. The throw becomes the same
            // `notok`/`Response timeout` the loop returned, via the `catch`.
            if (
              coinmWideRange &&
              timeProfile.inQueueStartTime &&
              timeProfile.inQueueEndTime
            ) {
              const diff =
                timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
              if (diff >= this.timeout) {
                Logger.error(
                  `BINANCE Queue time is too long ${diff / 1000} futures_getCandles coinm`,
                )
                throw new Error('Response timeout')
              }
            }
            const res = await client.getKlines({
              symbol,
              interval,
              startTime: start,
              endTime: end,
              limit: pageLimit,
            })
            timeProfile = this.endProfilerTime(timeProfile, 'exchange')
            return res.map((k) => ({
              open: `${k[1]}`,
              close: `${k[4]}`,
              high: `${k[2]}`,
              low: `${k[3]}`,
              time: k[0],
              volume: `${k[5]}`,
            }))
          },
        })
        return this.returnGood<CandleResponse[]>(timeProfile)(candles)
      } catch (e) {
        return this.handleBinanceErrors(
          this.futures_getCandles,
          symbol,
          interval,
          from,
          to,
          countData,
          this.endProfilerTime(timeProfile, 'exchange'),
        )(e)
      }
    }

    timeProfile =
      (await this.checkLimits(
        'futures_getCandles',
        'request',
        limit,
        timeProfile,
      )) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
      const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
      if (diff >= this.timeout) {
        Logger.error(
          `BINANCE Queue time is too long ${diff / 1000} futures_getCandles ${
            this.usdm ? 'usdm' : 'coinm'
          }`,
        )
        return this.returnBad(timeProfile)(new Error('Response timeout'))
      }
    }
    return client
      .getKlines(options)
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.returnGood<CandleResponse[]>(timeProfile)(
          res.map((k) => ({
            open: `${k[1]}`,
            close: `${k[4]}`,
            high: `${k[2]}`,
            low: `${k[3]}`,
            time: k[0],
            volume: `${k[5]}`,
          })),
        )
      })
      .catch(
        this.handleBinanceErrors(
          this.futures_getCandles,
          symbol,
          interval,
          from,
          to,
          countData,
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
    const client = this.usdm ? this.usdmClient : this.coinmClient
    if (!client) {
      return this.errorClient(timeProfile)
    }
    timeProfile =
      (await this.checkLimits(
        'getFundingRateHistory',
        'request',
        1,
        timeProfile,
      )) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return client
      .getFundingRateHistory({
        symbol,
        startTime: from ? +from : undefined,
        endTime: to ? +to : undefined,
        limit: limit ?? 1000,
      })
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.returnGood<FundingRateResponse[]>(timeProfile)(
          (res ?? []).map((r) => ({
            symbol: r.symbol,
            fundingRate: parseFloat(`${r.fundingRate}`),
            fundingTime: +r.fundingTime,
            markPrice:
              r.markPrice !== undefined && r.markPrice !== ''
                ? parseFloat(`${r.markPrice}`)
                : undefined,
          })),
        )
      })
      .catch(
        this.handleBinanceErrors(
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
    fromId?: number,
    startTime?: number,
    endTime?: number,
  ): Promise<BaseReturn<TradeResponse[]>> {
    if (this.futures) {
      return await this.futures_getTrades(symbol, fromId, startTime, endTime)
    }
    return await this.spot_getTrades(symbol, fromId, startTime, endTime)
  }

  async spot_getTrades(
    symbol: string,
    fromId?: number,
    startTime?: number,
    endTime?: number,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<TradeResponse[]>> {
    if (!this.client) {
      return this.errorClient(timeProfile)
    }
    timeProfile =
      (await this.checkLimits(
        'getCandles',
        'request',
        this.isNewLimit ? 2 : 1,
        timeProfile,
      )) || timeProfile
    const options: SymbolFromPaginatedRequestFromId = {
      symbol,
      limit: 1000,
    }
    if (fromId) {
      options.fromId = fromId
    }
    if (startTime) {
      options.startTime = startTime
    }
    if (endTime) {
      options.endTime = endTime
    }
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .getAggregateTrades(options)
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.returnGood<TradeResponse[]>(timeProfile)(
          res.map((k) => ({
            aggId: `${k.a}`,
            symbol,
            price: `${k.p}`,
            quantity: `${k.q}`,
            firstId: k.f,
            lastId: k.l,
            timestamp: k.T,
          })),
        )
      })
      .catch(
        this.handleBinanceErrors(
          this.spot_getTrades,
          symbol,
          fromId,
          startTime,
          endTime,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async futures_getTrades(
    symbol: string,
    fromId?: number,
    startTime?: number,
    endTime?: number,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<TradeResponse[]>> {
    const client = this.usdm ? this.usdmClient : this.coinmClient
    if (!this.client) {
      return this.errorClient(timeProfile)
    }
    timeProfile =
      (await this.checkLimits('getTrades', 'request', 20, timeProfile)) ||
      timeProfile
    const options: SymbolFromPaginatedRequestFromId = {
      symbol,
      limit: 1000,
    }
    if (fromId) {
      options.fromId = fromId
    }
    if (startTime) {
      options.startTime = startTime
    }
    if (endTime) {
      options.endTime = endTime
    }
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
      const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
      if (diff >= this.timeout) {
        Logger.error(
          `BINANCE Queue time is too long ${diff / 1000} futures_getTrades ${
            this.usdm ? 'usdm' : 'coinm'
          }`,
        )
        return this.returnBad(timeProfile)(new Error('Response timeout'))
      }
    }
    return client
      .getAggregateTrades(options)
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.returnGood<TradeResponse[]>(timeProfile)(
          res.map((k) => ({
            aggId: `${k.a}`,
            symbol,
            price: `${k.p}`,
            quantity: `${k.q}`,
            firstId: k.f,
            lastId: k.l,
            timestamp: k.T,
          })),
        )
      })
      .catch(
        this.handleBinanceErrors(
          this.futures_getTrades,
          symbol,
          fromId,
          startTime,
          endTime,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /** Get all prices
   */
  async getAllPrices(): Promise<BaseReturn<AllPricesResponse[]>> {
    if (this.futures) {
      return await this.futures_getAllPrices()
    }
    return await this.spot_getAllPrices()
  }

  async spot_getAllPrices(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<AllPricesResponse[]>> {
    if (!this.client) {
      return this.errorClient(timeProfile)
    }
    timeProfile =
      (await this.checkLimits(
        'latestPrices',
        'request',
        this.isNewLimit ? 4 : 2,
        timeProfile,
      )) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .getSymbolPriceTicker()
      .then((prices) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.returnGood<AllPricesResponse[]>(timeProfile)(
          [prices].flat().map((p) => ({
            pair: p.symbol,
            price: parseFloat(`${p.price}`),
          })),
        )
      })
      .catch(
        this.handleBinanceErrors(
          this.spot_getAllPrices,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async futures_getAllPrices(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<AllPricesResponse[]>> {
    const client = this.usdm ? this.usdmClient : this.coinmClient
    if (!client) {
      return this.errorClient(timeProfile)
    }
    if (!this.futures) {
      return this.errorFutures(timeProfile)
    }
    timeProfile =
      (await this.checkLimits(
        'futures_getAllPrices',
        'request',
        this.usdm ? 10 : 10,
        timeProfile,
      )) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
      const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
      if (diff >= this.timeout) {
        Logger.error(
          `BINANCE Queue time is too long ${diff / 1000} futures_getAllPrices ${
            this.usdm ? 'usdm' : 'coinm'
          }`,
        )
        return this.returnBad(timeProfile)(new Error('Response timeout'))
      }
    }
    return client
      .getMarkPrice()
      .then((prices) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.returnGood<AllPricesResponse[]>(timeProfile)(
          [prices].flat().map((p) => ({ pair: p.symbol, price: +p.markPrice })),
        )
      })
      .catch(
        this.handleBinanceErrors(
          this.futures_getAllPrices,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async futures_changeLeverage(
    symbol: string,
    leverage: number,
    _side?: PositionSide,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<number>> {
    const client = this.usdm ? this.usdmClient : this.coinmClient
    if (!client) {
      return this.errorClient(timeProfile)
    }
    if (!this.futures) {
      return this.errorFutures(timeProfile)
    }
    timeProfile =
      (await this.checkLimits(
        'futures_changeLeverage',
        'request',
        1,
        timeProfile,
      )) || timeProfile
    const input = { symbol, leverage, recvWindow: this.recvWindow }
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
      const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
      if (diff >= this.timeout) {
        Logger.error(
          `BINANCE Queue time is too long ${diff / 1000} futures_changeLeverage ${
            this.usdm ? 'usdm' : 'coinm'
          }`,
        )
        return this.returnBad(timeProfile)(new Error('Response timeout'))
      }
    }
    return client
      .setLeverage(input)
      .then((result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.returnGood<number>(timeProfile)(result.leverage)
      })
      .catch(
        this.handleBinanceErrors(
          this.futures_changeLeverage,
          symbol,
          leverage,
          _side,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async futures_getHedge(
    _symbol?: string,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<boolean>> {
    const client = this.usdm ? this.usdmClient : this.coinmClient
    if (!client) {
      return this.errorClient(timeProfile)
    }
    if (!this.futures) {
      return this.errorFutures(timeProfile)
    }
    timeProfile =
      (await this.checkLimits(
        'futures_getHedge',
        'request',
        30,
        timeProfile,
      )) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
      const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
      if (diff >= this.timeout) {
        Logger.error(
          `BINANCE Queue time is too long ${diff / 1000} futures_getHedge ${
            this.usdm ? 'usdm' : 'coinm'
          }`,
        )
        return this.returnBad(timeProfile)(new Error('Response timeout'))
      }
    }
    return client
      .getCurrentPositionMode()
      .then((result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.returnGood<boolean>(timeProfile)(result.dualSidePosition)
      })
      .catch(
        this.handleBinanceErrors(
          this.futures_getHedge,
          _symbol,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async futures_setHedge(
    value: boolean,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<boolean>> {
    const client = this.usdm ? this.usdmClient : this.coinmClient
    if (!client) {
      return this.errorClient(timeProfile)
    }
    if (!this.futures) {
      return this.errorFutures(timeProfile)
    }
    timeProfile =
      (await this.checkLimits('futures_setHedge', 'request', 1, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
      const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
      if (diff >= this.timeout) {
        Logger.error(
          `BINANCE Queue time is too long ${diff / 1000} futures_setHedge ${
            this.usdm ? 'usdm' : 'coinm'
          }`,
        )
        return this.returnBad(timeProfile)(new Error('Response timeout'))
      }
    }
    return client
      .setPositionMode({ dualSidePosition: value ? 'true' : 'false' })
      .then((result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.returnGood<boolean>(timeProfile)(result.code === 200)
      })
      .catch(
        this.handleBinanceErrors(
          this.futures_setHedge,
          value,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async futures_changeMarginType(
    symbol: string,
    margin: MarginType,
    _leverage: number,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<MarginType>> {
    const client = this.usdm ? this.usdmClient : this.coinmClient
    if (!client) {
      return this.errorClient(timeProfile)
    }
    if (!this.futures) {
      return this.errorFutures(timeProfile)
    }
    timeProfile =
      (await this.checkLimits('latestPrices', 'request', 1, timeProfile)) ||
      timeProfile
    const input = { symbol, marginType: margin, recvWindow: this.recvWindow }
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
      const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
      if (diff >= this.timeout) {
        Logger.error(
          `BINANCE Queue time is too long ${diff / 1000} futures_changeMarginType ${
            this.usdm ? 'usdm' : 'coinm'
          }`,
        )
        return this.returnBad(timeProfile)(new Error('Response timeout'))
      }
    }
    return client
      .setMarginType(input)
      .then((result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return result.code === 200
          ? this.returnGood<MarginType>(timeProfile)(margin)
          : this.returnBad(timeProfile)(new Error(result.msg))
      })
      .catch(
        this.handleBinanceErrors(
          this.futures_changeMarginType,
          symbol,
          margin,
          _leverage,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async futures_getPositions(
    _symbol?: string,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<PositionInfo[]>> {
    const client = this.usdm ? this.usdmClient : this.coinmClient
    if (!client) {
      return this.errorClient(timeProfile)
    }
    if (!this.futures) {
      return this.errorFutures(timeProfile)
    }
    timeProfile =
      (await this.checkLimits(
        'futures_getPositions',
        'request',
        5,
        timeProfile,
      )) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
      const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
      if (diff >= this.timeout) {
        Logger.error(
          `BINANCE Queue time is too long ${diff / 1000} futures_getPositions ${
            this.usdm ? 'usdm' : 'coinm'
          }`,
        )
        return this.returnBad(timeProfile)(new Error('Response timeout'))
      }
    }
    return client
      .getAccountInformation()
      .then(
        (
          result: FuturesAccountInformation | FuturesCoinMAccountInformation,
        ) => {
          timeProfile = this.endProfilerTime(timeProfile, 'exchange')
          return this.returnGood<PositionInfo[]>(timeProfile)(
            result.positions.map(
              (p: FuturesAccountPosition | FuturesCoinMAccountPosition) => ({
                ...p,
                maxNotional:
                  'maxNotional' in p ? `${p.maxNotional}` : undefined,
                notional: 'notional' in p ? `${p.notional}` : undefined,
                isolatedWallet:
                  'isolatedWallet' in p ? `${p.isolatedWallet}` : '',
                bidNotional:
                  'bidNotional' in p ? `${p.bidNotional}` : undefined,
                askNotional:
                  'askNotional' in p ? `${p.askNotional}` : undefined,
                initialMargin: `${p.initialMargin}`,
                maintMargin: `${p.maintMargin}`,
                unrealizedProfit: `${p.unrealizedProfit}`,
                positionInitialMargin: `${p.positionInitialMargin}`,
                openOrderInitialMargin: `${p.openOrderInitialMargin}`,
                leverage: `${p.leverage}`,
                entryPrice: `${p.entryPrice}`,
                positionAmt: `${p.positionAmt}`,
              }),
            ),
          )
        },
      )
      .catch(
        this.handleBinanceErrors(
          this.futures_getPositions,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /**
   * The account's trades on one symbol strictly before `sinceMs`, newest
   * first. Futures read `/fapi/v1/userTrades` (USDⓈ-M) or `/dapi/v1/userTrades`
   * (COIN-M) over the 7 days before `sinceMs` (the venue's default 7 days when
   * omitted). Spot reads `/api/v3/myTrades`, whose window is capped at 24 h,
   * as seven 24 h slices covering the same 7 days (the venue's most recent
   * trades when `sinceMs` is omitted). The feed is per-symbol, so without a
   * symbol this answers an empty page.
   *
   * A trade carries no client order id, so each distinct order is looked up
   * once (`getOrder` by order id) to tell the bot's own orders from a hand
   * trade or the venue's own close; see `binanceOrderOrigin`. Lookups stop at
   * `maxOrders`, and the answer is cut at the newest trade whose order could
   * not be attributed, so it is always an unbroken newest-first run.
   *
   * `cut` says whether trades of the window are missing from the answer: an
   * order that could not be looked up, more than `maxOrders` orders, or more
   * trades than `maxPages` pages hold. Spec `084`.
   */
  async getAccountFills(
    sinceMs?: number,
    symbol?: string,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<AccountFill[]> & { cut?: boolean }> {
    const client = this.futures
      ? this.usdm
        ? this.usdmClient
        : this.coinmClient
      : this.client
    if (!symbol || !client) {
      return this.returnGood<AccountFill[]>(timeProfile)([])
    }
    const day = 24 * 60 * 60 * 1000
    // Spot caps a window at 24 h; futures at 7 days.
    const window = this.futures ? 7 * day : day
    const slices = this.futures ? 1 : 7
    const limit = 1000
    const maxPages = 5
    const maxOrders = 20
    const weight = this.futures ? (this.usdm ? 5 : 20) : 20
    const orderWeight = this.futures ? 1 : this.isNewLimit ? 4 : 2
    const trades = new Map<string, BinanceFuturesTrade>()
    let pagesCut = false
    const clientIds = new Map<string, string>()
    const readTrades = async (params: { symbol: string } & Record<string, unknown>) => {
      if (this.futures) {
        return ((await (client as USDMClient).getAccountTrades(
          params as unknown as Parameters<USDMClient['getAccountTrades']>[0],
        )) ?? []) as unknown as BinanceFuturesTrade[]
      }
      const rows = ((await (client as MainClient).getAccountTradeList(
        params as unknown as Parameters<MainClient['getAccountTradeList']>[0],
      )) ?? []) as unknown as BinanceSpotTrade[]
      return rows.map(binanceSpotTradeAsTrade)
    }
    try {
      for (let slice = 0; slice < slices; slice++) {
        // Slices walk back from `sinceMs`, newest first. Without it there is
        // no window to slice: one read of the venue's default.
        if (!sinceMs && slice > 0) {
          break
        }
        const endTime = sinceMs ? +sinceMs - 1 - slice * window : undefined
        let startTime = endTime ? endTime - window + 1 : undefined
        for (let page = 0; page < maxPages; page++) {
          timeProfile =
            (await this.checkLimits(
              'getAccountFills',
              'request',
              weight,
              timeProfile,
            )) || timeProfile
          timeProfile = this.startProfilerTime(timeProfile, 'exchange')
          const rows = await readTrades({
            symbol,
            limit,
            ...(startTime ? { startTime } : {}),
            ...(endTime ? { endTime } : {}),
          })
          timeProfile = this.endProfilerTime(timeProfile, 'exchange')
          for (const r of rows) {
            trades.set(`${r.id}`, r)
          }
          if (rows.length < limit) {
            break
          }
          // A full page may be the oldest end of the window: step past its
          // newest trade so the most recent ones are always read.
          const newest = Math.max(...rows.map((r) => +r.time))
          if (endTime && newest >= endTime) {
            break
          }
          if (!Number.isFinite(newest) || page === maxPages - 1) {
            pagesCut = true
            break
          }
          startTime = newest + 1
        }
      }
      const newestFirst = [...trades.values()].sort(
        (a, b) => +b.time - +a.time,
      )
      for (const t of newestFirst) {
        const orderId = `${t.orderId}`
        if (clientIds.has(orderId)) {
          continue
        }
        if (clientIds.size >= maxOrders) {
          break
        }
        timeProfile =
          (await this.checkLimits(
            'getOrder',
            'request',
            orderWeight,
            timeProfile,
          )) || timeProfile
        timeProfile = this.startProfilerTime(timeProfile, 'exchange')
        const order = await (client as USDMClient)
          .getOrder({ symbol, orderId: +orderId })
          .catch((e: Error & { code?: number }) => {
            if (e?.code === -2013) {
              return undefined
            }
            throw e
          })
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (!order) {
          break
        }
        clientIds.set(orderId, `${order.clientOrderId ?? ''}`)
      }
      const fills = binanceTradesToAccountFills(
        newestFirst,
        clientIds,
        // Spot fees count in the quote coin, as on USDⓈ-M.
        !this.futures || !!this.usdm,
      )
      return {
        ...this.returnGood<AccountFill[]>(timeProfile)(fills),
        cut: pagesCut || fills.length < newestFirst.length,
      }
    } catch (e) {
      return this.handleBinanceErrors<BaseReturn<AccountFill[]>>(
        this.getAccountFills,
        sinceMs,
        symbol,
        this.endProfilerTime(timeProfile, 'exchange'),
      )(e as Error & { code?: number })
    }
  }

  /**
   * Check info from binance provider about limis and set them to {@link BinanceExchange#info}
   * If limits exceede - call {@link BinanceExchange} function to wait to reset limits
   */
  protected async checkLimits(
    request: string,
    type: 'order' | 'request',
    weight = 1,
    timeProfile?: TimeProfile,
  ): Promise<TimeProfile | void> {
    if (timeProfile) {
      timeProfile = this.startProfilerTime(timeProfile, 'queue')
    }
    let limit = 0
    if (this.domain === ExchangeDomain.us) {
      if (type === 'order') {
        limit = await limitHelper.addOrderUS(this.key)
      }
      if (type === 'request') {
        limit = await limitHelper.addWeightUS(weight)
      }
    } else {
      if (type === 'order') {
        limit = this.usdm
          ? await limitHelper.addOrderUsdm(this.key)
          : this.coinm
            ? await limitHelper.addOrderCoinm(this.key)
            : await limitHelper.addOrder(this.key)
      }
      if (type === 'request') {
        limit = this.usdm
          ? await limitHelper.addWeightUsdm(weight)
          : this.coinm
            ? await limitHelper.addWeightCoinm(weight)
            : await limitHelper.addWeight(weight)
      }
    }
    if (limit > 0) {
      Logger.log(
        `Binance request must sleep for ${limit / 1000}s. Method: ${request}`,
      )

      await sleep(limit)
      if (type === 'order') {
        await this.checkLimits(request, type)
      }
      if (type === 'request') {
        await this.checkLimits(request, type, weight)
      }
    }
    if (timeProfile) {
      timeProfile = this.endProfilerTime(timeProfile, 'queue')
    }
    return timeProfile
  }

  get usdm() {
    return this.futures === Futures.usdm
  }

  get coinm() {
    return this.futures === Futures.coinm
  }

  /**
   * Handle errors from Binance API<br/>
   *
   * If error code is in {@link BinanceExchange#retryErrors} and attemp is less than {@link BinanceExchange#retry} - retry action
   */
  protected handleBinanceErrors<T>(
    cb: (...args: any[]) => Promise<T>,
    ...args: any[]
  ) {
    return async (
      e: Error & { code?: number; response?: string; responseText?: string },
    ) => {
      const tls =
        'Client network socket disconnected before secure TLS connection was established'.toLowerCase()
      const overloaded =
        'Server is currently overloaded with other requests. Please try again in a few minutes'.toLowerCase()
      const restApiNotEnabled = 'Rest API trading is not enabled'.toLowerCase()
      const throttled =
        'Request throttled by system-level protection'.toLowerCase()
      const html500 = '500 internal server error'
      const timeProfile: TimeProfile = args[args.length - 1]
      const msg = describeBinanceError(e)
      if (
        this.retryErrors.includes(e.code || 0) ||
        e.response ||
        msg.toLowerCase().indexOf('fetch failed'.toLowerCase()) !== -1 ||
        msg.toLowerCase().indexOf(overloaded) !== -1 ||
        msg.toLowerCase().indexOf('outside of the recvWindow'.toLowerCase()) !==
          -1 ||
        msg.toLowerCase().indexOf('Not Found'.toLowerCase()) !== -1 ||
        msg
          .toLowerCase()
          .indexOf(
            'Unknown error, please check your request or try again later'.toLowerCase(),
          ) !== -1 ||
        msg.toLowerCase().indexOf(tls) !== -1 ||
        msg.toLowerCase().indexOf(restApiNotEnabled) !== -1 ||
        msg.toLowerCase().indexOf(throttled) !== -1 ||
        msg.toLowerCase().indexOf(html500) !== -1
      ) {
        if (timeProfile.attempts < this.retry) {
          if (
            msg
              .toLowerCase()
              .indexOf(
                'Unknown error, please check your request or try again later'.toLowerCase(),
              ) !== -1
          ) {
            Logger.warn(`${args}`)
          }
          if (msg.toLowerCase().indexOf(throttled) !== -1 || e.code === -1008) {
            Logger.warn(
              `Request throttled by system-level protection sleep 10s`,
            )
            await sleep(10 * 1000)
          }
          if (msg.toLowerCase().indexOf('fetch failed') !== -1) {
            Logger.warn(`fetch failed sleep 5s`)
            await sleep(5 * 1000)
          }
          if (msg.toLowerCase().indexOf(overloaded) !== -1) {
            Logger.warn(`Binance overloaded ${overloaded}. Wait 10s`)
            await sleep(10 * 1000)
          }
          if (msg.toLowerCase().indexOf(tls) !== -1) {
            Logger.warn(`Tls sleep 10s`)
            await sleep(10 * 1000)
          }
          if (msg.toLowerCase().indexOf(restApiNotEnabled) !== -1) {
            Logger.warn(`Rest API trading is not enabled sleep 10s`)
            await sleep(10 * 1000)
          }
          if (msg.toLowerCase().indexOf(html500) !== -1) {
            Logger.warn(
              `Binance returned HTML 500 Internal Server Error, sleep 10s`,
            )
            await sleep(10 * 1000)
          }
          if (e.code === -1015) {
            const time = this.coinm ? 61000 : 11000
            Logger.warn(
              `Too many new order key#${keyFingerprint(this.key)}, sleep ${time / 1000}s`,
            )
            await sleep(time)
          }
          if (e.code === -1008) {
            if (!this.isUs) {
              limitHelper.setLimits({
                orderCount10s: '100000',
                usedWeight1m: '100000',
              })
              limitHelper.setLimitsCoinm({
                orderCount10s: '100000',
                usedWeight1m: '100000',
              })
              limitHelper.setLimitsUsdm({
                orderCount10s: '100000',
                usedWeight1m: '100000',
              })
            } else {
              limitHelper.setLimitsUS({
                orderCount10s: '100000',
                usedWeight1m: '100000',
              })
            }

            const bannedTime = msg.toLowerCase().match(/\d{13,13}/)?.[0]
            if (
              bannedTime &&
              !isNaN(+bannedTime) &&
              +new Date(+bannedTime) > +new Date()
            ) {
              if (this.futures) {
                if (this.coinm) {
                  limitHelper.setBannedTime(+bannedTime, 'coinm')
                } else {
                  limitHelper.setBannedTime(+bannedTime, 'usdm')
                }
              } else {
                if (this.isUs) {
                  limitHelper.setBannedTime(+bannedTime, 'us')
                } else {
                  limitHelper.setBannedTime(+bannedTime, 'com')
                }
              }
              Logger.warn(
                `Get ${msg}, bannedTime: ${bannedTime}, ${
                  !this.futures ? 'spot' : this.coinm ? 'coinm' : 'futures'
                }`,
              )
              await sleep(+bannedTime + 1 - +new Date())
            } else {
              Logger.warn(
                `Get ${msg}, sleep 30s, ${
                  !this.futures ? 'spot' : this.coinm ? 'coinm' : 'futures'
                }`,
              )
              await sleep(30 * 1000)
            }
          }
          if (e.responseText && e.responseText.indexOf('403') !== -1) {
            if (this.domain === ExchangeDomain.com) {
              // don't retry 403 error
              limitHelper.setLimits({
                orderCount10s: '100000',
                usedWeight1m: '100000',
              })
              limitHelper.setLimitsCoinm({
                orderCount10s: '100000',
                usedWeight1m: '100000',
              })
              limitHelper.setLimitsUsdm({
                orderCount10s: '100000',
                usedWeight1m: '100000',
              })
            }
            if (this.domain === ExchangeDomain.us) {
              limitHelper.setLimitsUS({
                orderCount10s: '100000',
                usedWeight1m: '100000',
              })
            }

            return this.returnBad(timeProfile)(e)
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
        return this.returnBad(timeProfile)(e)
      }
    }
  }

  /**
   * Convert Binance order to Common order
   *
   * @param {Order} order to convert
   * @returns {CommonOrder} Common order result
   */
  private convertOrder(
    order: SpotOrder | OrderResponseResult | OrderResponseFull,
  ): CommonOrder {
    const orderStatus = (status: OrderStatus): OrderStatusType => {
      if (
        status === 'FILLED' ||
        status === 'CANCELED' ||
        status === 'NEW' ||
        status === 'PARTIALLY_FILLED'
      ) {
        return status
      }
      return 'CANCELED'
    }
    const orderType = (type: OrderType): OrderTypeT => {
      if (type === 'LIMIT' || type === 'MARKET') {
        return type
      }
      return 'MARKET'
    }
    // Binance states the fee per FILL, never on the order: `GET /api/v3/order`
    // and the futures order endpoint carry no commission field whatsoever, so
    // a FULL placement response is the only order-scoped place it appears.
    // Each fill names its own `commissionAsset`, which is load-bearing rather
    // than decorative — an account with "pay fees in BNB" enabled is charged
    // in BNB, which is neither side of the traded pair, and a single order can
    // straddle two fee assets when the BNB balance runs out mid-fill.
    const fills =
      'fills' in order && Array.isArray(order.fills) ? order.fills : []
    const fee = normalizeOrderFees(
      fills.map((f) => ({ amount: f.commission, asset: f.commissionAsset })),
      'charge-positive',
    )
    return {
      ...fee,
      symbol: order.symbol,
      orderId: `${order.orderId}`,
      clientOrderId: order.clientOrderId,
      transactTime:
        ('transactTime' in order ? order.transactTime : 0) ||
        ('time' in order ? order.time : 0) ||
        -1,
      updateTime:
        ('updateTime' in order ? order.updateTime : 0) ||
        ('time' in order ? order.time : 0) ||
        -1,
      price: `${order.price}`,
      origQty: `${order.origQty}`,
      executedQty: `${order.executedQty}`,
      cummulativeQuoteQty: `${order.cummulativeQuoteQty}`,
      status: orderStatus(order.status),
      type: orderType(order.type),
      side: order.side,
      fills: fills.map((f, i) => ({
        price: `${f.price}`,
        qty: `${f.qty}`,
        commission: `${f.commission}`,
        commissionAsset: f.commissionAsset,
        tradeId: fillTradeId(f, order.orderId, i),
      })),
    }
  }

  private futures_convertOrder(
    order: NewOrderResult | OrderResult,
  ): CommonOrder {
    const orderStatus = (status: OrderStatus): OrderStatusType => {
      if (
        status === 'FILLED' ||
        status === 'CANCELED' ||
        status === 'NEW' ||
        status === 'PARTIALLY_FILLED'
      ) {
        return status
      }
      return 'CANCELED'
    }
    const orderType = (type: FuturesOrderType): OrderTypeT => {
      if (type === 'LIMIT' || type === 'MARKET') {
        return type
      }
      return 'MARKET'
    }
    // No fee fields here on purpose. Binance USD-M/COIN-M return no
    // commission on either the placement response or `GET /fapi/v1/order` —
    // the only order-scoped sources are `userTrades` (an extra weighted
    // request per order) and the `ORDER_TRADE_UPDATE` user-stream event, which
    // already carries `commission`/`commissionAsset` all the way into main-app
    // and is where futures fees are captured. Emitting a 0 here would be worse
    // than emitting nothing: the caller would book a free fill instead of
    // keeping its estimate.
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
      orderId: order.orderId.toString(),
      clientOrderId: order.clientOrderId,
      updateTime: order.updateTime,
      status: orderStatus(order.status),
      type: orderType(order.type),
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

  protected errorClient(timeProfile: TimeProfile) {
    return this.returnBad(timeProfile)(new Error('Cannot connect to Binance'))
  }

  private errorFutures(timeProfile: TimeProfile) {
    return this.returnBad(timeProfile)(new Error('Futures type missed'))
  }

  getUsage() {
    return limitHelper.getUsage()
  }

  async futures_leverageBracket(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<LeverageBracket[]>> {
    const client = this.usdm ? this.usdmClient : this.coinmClient
    if (!client) {
      return this.errorClient(timeProfile)
    }
    if (!this.futures) {
      return this.errorFutures(timeProfile)
    }
    timeProfile =
      (await this.checkLimits('leverageBracket', 'request', 1, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
      const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
      if (diff >= this.timeout) {
        Logger.error(
          `BINANCE Queue time is too long ${diff / 1000} futures_leverageBracket ${
            this.usdm ? 'usdm' : 'coinm'
          }`,
        )
        return this.returnBad(timeProfile)(new Error('Response timeout'))
      }
    }
    return client
      .getNotionalAndLeverageBrackets()
      .then((result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        const data = [result].flat().map((r) => ({
          symbol: r.symbol,
          leverage: r.brackets[0].initialLeverage,
          step: 1,
          min: 1,
        }))
        return this.returnGood<LeverageBracket[]>(timeProfile)(data)
      })
      .catch(
        this.handleBinanceErrors(
          this.futures_leverageBracket,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }
}

export default BinanceExchange
