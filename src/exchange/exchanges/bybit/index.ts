import AbstractExchange, {
  type BookTicker,
  Exchange,
} from '../../abstractExchange'
import { noBookTicker, toBookTicker } from '../bookTicker'
import { refusesSymbol } from '../accountFillsSymbol'
import {
  AllPricesResponse,
  AccountFill,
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
  TimeProfile,
  RebateOverview,
  RebateRecord,
  BybitHost,
  bybitHostMap,
  KeyPermissions,
  VenueAccount,
  VenueAccountPosition,
} from '../../types'
import {
  parseBybitApiKey,
  unknownPermissions,
} from '../../helpers/keyPermissions'
import {
  RestClientV5 as BybitClient,
  AccountOrderV5,
  OrderParamsV5,
  KlineIntervalV3,
  OrderTypeV5,
  APIResponseV3WithTime,
  FeeRateV5,
  CategoryV5,
  SpotInstrumentInfoV5,
  LinearInverseInstrumentInfoV5,
  GetKlineParamsV5,
  SetLeverageParamsV5,
  PositionV5,
  SwitchIsolatedMarginParamsV5,
  AccountMarginModeV5,
  CategoryCursorListV5,
  InstrumentStatusV5,
} from 'bybit-api'
import { RestClientV5 as BybitOrderClient } from '../../../bybit-custom/rest-client-v5'
import limitHelper from './limit'
import {
  normalizeOrderFees,
  normalizeSidedOrderFee,
} from '../../helpers/orderFee'
import { Logger } from '@nestjs/common'
import { sleep } from '../../../utils/sleepUtils'
import { keyFingerprint } from '../../../utils/keyFingerprint'
import { pageCandleRange } from '../../helpers/candlePager'
import {
  readMergedCandles,
  unsupportedInterval,
} from '../../helpers/mergedCandles'
import { datedDeliveryTime } from '../../helpers/deliveryTime'
import { timeIntervalMap } from '../okx'
import { pooledMarginFromBybit, unifiedSpendableCap } from './unifiedSpendable'
import {
  VENUE_ACCOUNT_SETTLE_COINS,
  venueAccountPositions,
  venueAccountRequest,
  venueAccountSpotLimit,
  venueAccountUsdt,
} from './venueAccount'
import { bybitHistoryWindows, bybitOrderNotFoundReason } from './historyWindows'
import {
  ATTEMPT_MS,
  EXTRA_ORDER_TRIES,
  closeRetryDelay,
  isMarketClose,
  isOrderRateRefusal,
} from './orderRateRetry'
import {
  BybitExecution,
  bybitExecutionToAccountFill,
  isBybitFill,
} from './accountFills'

/**
 * Most bars `/v5/market/kline` serves in one call, on every category.
 * MEASURED against the live API (spec 024 §2.2) — asking for 1500 returns
 * 1000, silently, with `retCode: 0`. The single-call path below still asks for
 * `countData || 200`: that is a caller's page size, not this cap, and every
 * caller that passes a count relies on getting exactly what it asked for.
 */
const CANDLE_PAGE_SIZE = 1000

/** Bybit's own interval names. The widths it lacks are in `mergedFrom`. */
const bybitIntervals: Partial<Record<ExchangeIntervals, KlineIntervalV3>> = {
  [ExchangeIntervals.oneM]: '1',
  [ExchangeIntervals.threeM]: '3',
  [ExchangeIntervals.fiveM]: '5',
  [ExchangeIntervals.fifteenM]: '15',
  [ExchangeIntervals.thirtyM]: '30',
  [ExchangeIntervals.oneH]: '60',
  [ExchangeIntervals.twoH]: '120',
  [ExchangeIntervals.fourH]: '240',
  [ExchangeIntervals.sixH]: '360',
  [ExchangeIntervals.twelveH]: '720',
  [ExchangeIntervals.oneD]: 'D',
  [ExchangeIntervals.oneW]: 'W',
  [ExchangeIntervals.oneMonth]: 'M',
}

/** The widths it does not serve, and the one each is merged from (spec 069). */
const mergedFrom: Partial<Record<ExchangeIntervals, ExchangeIntervals>> = {
  [ExchangeIntervals.eightH]: ExchangeIntervals.fourH,
  [ExchangeIntervals.threeD]: ExchangeIntervals.oneD,
}

class BybitError extends Error {
  code: number

  constructor(message: string, code: number) {
    super(message)
    this.code = code
  }
}

/**
 * Authoritative per-symbol asset class from Bybit's `symbolType` field on the
 * v5 instruments-info response. This is Bybit's OWN classification — no name
 * heuristics. Spot tags tokenized equities `xstocks`; linear (perps) tags them
 * `stock` and tags oil/precious-metal perps `commodity` (Bybit itself labels
 * XAU/XAG `commodity`, so we keep that — re-bucketing by ticker name would be a
 * forbidden heuristic). Crypto rows carry `''`/`adventure`/`innovation` → we
 * return undefined so main-app defaults them to crypto. The forex/metal/etf/
 * index arms are 1:1 passthroughs that only fire if Bybit literally emits that
 * value, so they can never produce a false positive.
 */
function bybitAssetClass(symbolType?: string): ExchangeInfo['assetClass'] {
  switch (symbolType) {
    case 'xstocks':
    case 'stock':
      return 'stock'
    case 'commodity':
      return 'commodity'
    case 'forex':
      return 'forex'
    case 'metal':
      return 'metal'
    case 'etf':
      return 'etf'
    case 'index':
      return 'index'
    default:
      return undefined
  }
}

class BybitExchange extends AbstractExchange implements Exchange {
  /** Bybit client */
  protected client: BybitClient
  /** Bybit order client */
  private orderClient: BybitOrderClient
  /** Retry count. Default 10 */
  protected retry: number
  /** Array of error codes, after which retry attempt is executed */
  protected retryErrors: string[]
  private makerFee: number
  private takerFee: number
  protected futures?: Futures
  private accountType?: number
  private marginMode?: AccountMarginModeV5

  constructor(
    futures: Futures,
    key: string,
    secret: string,
    _passphrase?: string,
    _environment?: string,
    _keysType?: string,
    _okxSource?: string,
    code?: string,
    bybitHost?: BybitHost,
    _subaccount?: boolean,
  ) {
    super({ key, secret })
    const options = {
      key: this.key ?? '',
      secret: this.secret ?? '',
      testnet: process.env.ENV === 'sandbox',
      recv_window: 30000,
      baseUrl: bybitHostMap[bybitHost ?? BybitHost.com] || bybitHostMap.com,
    }
    this.client = new BybitClient(options)
    this.orderClient = new BybitOrderClient(options, {
      headers: { referer: code },
    })
    this.retry = 10
    this.retryErrors = [
      '10006',
      '12816',
      '12146',
      '12147',
      '5004',
      '10000',
      '10016',
      '502',
      '12149',
    ]
    this.makerFee = 0.001
    this.takerFee = 0.001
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

  private errorFutures(timeProfile: TimeProfile) {
    return this.returnBad(timeProfile)(new Error('Futures type missed'))
  }

  async getUid(timeProfile = this.getEmptyTimeProfile()) {
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .getQueryApiKey()
      .then(async (result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        //@ts-ignore
        if (result.retCode === 0 && !result.result.isMaster) {
          return this.returnGood<number>(timeProfile)(
            //@ts-ignore
            result.result.parentUid ?? -1,
          )
        }
        return this.returnGood<number>(timeProfile)(
          result.retCode === 0 ? result.result.userID : -1,
        )
      })
      .catch(
        this.handleBybitErrors(
          this.getUid,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async getAffiliate(
    uid: string | number,
    timeProfile = this.getEmptyTimeProfile(),
  ) {
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .getPrivate('/v5/user/aff-customer-info', { uid })
      .then((result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.returnGood<boolean>(timeProfile)(result.retCode === 0)
      })
      .catch(
        this.handleBybitErrors(
          this.getAffiliate,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /**
   * The long and the short position row of a symbol whose sides have their own
   * leverage, which on Bybit takes hedge mode AND isolated margin. `null` in any
   * other mode. The account is read again on each call: the instance's cached
   * margin mode can be older than a change made on the venue. A refused read
   * throws.
   */
  private async isolatedHedgeRows(
    symbol: string,
  ): Promise<{ long?: PositionV5; short?: PositionV5 } | null> {
    await this.checkLimits('getAccountInfo', 'get')
    const account = await this.client.getAccountInfo()
    if (account.retMsg !== 'OK') {
      throw new BybitError(account.retMsg, account.retCode)
    }
    this.marginMode = account.result.marginMode
    this.accountType = account.result.unifiedMarginStatus
    const perSymbolMargin =
      this.accountType === 1 || (this.coinm && this.accountType < 5)
    if (!perSymbolMargin && this.marginMode !== 'ISOLATED_MARGIN') {
      return null
    }
    await this.checkLimits('getPositionInfo', 'get')
    const positions = await this.readAllPages((cursor) =>
      this.client.getPositionInfo({
        category: this.getCategory() as 'linear' | 'inverse',
        symbol,
        ...(cursor ? { cursor } : {}),
      }),
    )
    if (!positions.ok) {
      throw new BybitError(positions.retMsg, positions.retCode)
    }
    const { list } = positions
    if (
      list.some((p) => p.positionIdx === 0) ||
      (perSymbolMargin && list.some((p) => p.tradeMode !== 1))
    ) {
      return null
    }
    return {
      long: list.find((p) => p.positionIdx === 1),
      short: list.find((p) => p.positionIdx === 2),
    }
  }

  async futures_changeLeverage(
    symbol: string,
    leverage: number,
    side?: PositionSide,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<number>> {
    if (!this.futures) {
      return this.errorFutures(timeProfile)
    }
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    let buyLeverage = `${leverage}`
    let sellLeverage = `${leverage}`
    if (side && side !== PositionSide.BOTH) {
      try {
        const rows = await this.isolatedHedgeRows(symbol)
        if (rows) {
          const long = side === PositionSide.LONG
          const other = (long ? rows.short : rows.long)?.leverage
          if (!other || !(+other > 0)) {
            return this.returnBad(
              this.endProfilerTime(timeProfile, 'exchange'),
            )(
              new BybitError(
                `Leverage not changed: cannot read the current ${long ? 'short' : 'long'} leverage of ${symbol}`,
                0,
              ),
            )
          }
          buyLeverage = long ? buyLeverage : other
          sellLeverage = long ? other : sellLeverage
        }
      } catch (e) {
        return this.handleBybitErrors(
          this.futures_changeLeverage,
          symbol,
          leverage,
          side,
          this.endProfilerTime(timeProfile, 'exchange'),
        )(e)
      }
    }
    return this.client
      .setLeverage({
        category: this.getCategory() as SetLeverageParamsV5['category'],
        symbol,
        buyLeverage,
        sellLeverage,
      })
      .then((result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (
          result.retMsg === 'OK' ||
          result.retMsg.toLowerCase().indexOf('leverage not modified') !== -1
        ) {
          return this.returnGood<number>(timeProfile)(leverage)
        }
        return this.handleBybitErrors(
          this.futures_changeLeverage,
          symbol,
          leverage,
          side,
          this.endProfilerTime(timeProfile, 'exchange'),
        )(new BybitError(result.retMsg, result.retCode))
      })
      .catch(
        this.handleBybitErrors(
          this.futures_changeLeverage,
          symbol,
          leverage,
          side,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async futures_getBalance() {
    return this.getBalance()
  }

  async futures_openOrder(order: {
    symbol: string
    side: OrderTypes
    quantity: number
    price: number
    newClientOrderId?: string
    type?: 'LIMIT' | 'MARKET'
    reduceOnly?: boolean
    positionSide?: PositionSide
  }) {
    return this.openOrder(order)
  }

  async futures_getOrder(data: { symbol: string; newClientOrderId: string }) {
    return this.getOrder(data)
  }

  async futures_cancelOrder(order: {
    symbol: string
    newClientOrderId: string
  }) {
    return this.cancelOrder(order)
  }

  async futures_cancelOrderByOrderIdAndSymbol(order: {
    symbol: string
    orderId: string
  }) {
    return this.cancelOrderByOrderIdAndSymbol(order)
  }

  async futures_latestPrice(symbol: string) {
    return this.latestPrice(symbol)
  }

  async futures_getExchangeInfo(symbol: string) {
    return this.getExchangeInfo(symbol)
  }

  async futures_getAllExchangeInfo() {
    return this.getAllExchangeInfo()
  }

  async futures_getAllOpenOrders(symbol?: string, returnOrders?: false) {
    return this.getAllOpenOrders(symbol, returnOrders)
  }

  async futures_getUserFees(symbol: string) {
    return this.getUserFees(symbol)
  }

  async futures_getAllUserFees() {
    return this.getAllUserFees()
  }

  async futures_getPositions(
    symbol?: string,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<PositionInfo[]>> {
    if (!this.futures) {
      return this.errorFutures(timeProfile)
    }
    timeProfile =
      (await this.checkLimits('futures_getPositions', 'get', timeProfile)) ||
      timeProfile
    const category = this.getCategory()
    if (category === 'linear' && !symbol) {
      const data: PositionInfo[] = []
      const allPairs = await this.getAllExchangeInfo()
      if (allPairs.status === StatusEnum.notok) {
        return allPairs
      }
      const coins = new Set(allPairs.data.map((p) => p.quoteAsset.name))
      timeProfile = this.startProfilerTime(timeProfile, 'exchange')
      for (const coin of coins) {
        // A settle coin that fails must fail the WHOLE read: returning the
        // coins that did answer would hand the caller a short list stamped OK,
        // and a missing symbol reads as a closed position. `symbol` is passed
        // to the handler (undefined here) so its retry re-enters this branch
        // instead of taking the TimeProfile as a symbol.
        const failed = await this.readAllPages((cursor) =>
          this.client.getPositionInfo({
            category,
            limit: 200,
            settleCoin: coin,
            ...(cursor ? { cursor } : {}),
          }),
        )
          .then(async (result) => {
            if (result.ok) {
              for (const p of result.list.filter(
                (pos) => pos.positionStatus === 'Normal',
              )) {
                data.push(await this.convertPosition(p))
              }
              return null
            }
            return this.handleBybitErrors<BaseReturn<PositionInfo[]>>(
              this.futures_getPositions,
              symbol,
              this.endProfilerTime(timeProfile, 'exchange'),
            )(new BybitError(result.retMsg, result.retCode))
          })
          .catch(
            this.handleBybitErrors<BaseReturn<PositionInfo[]>>(
              this.futures_getPositions,
              symbol,
              this.endProfilerTime(timeProfile, 'exchange'),
            ),
          )
        if (failed) {
          return failed
        }
      }
      timeProfile = this.endProfilerTime(timeProfile, 'exchange')
      return this.returnGood<PositionInfo[]>(timeProfile)(data)
    }
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.readAllPages((cursor) =>
      this.client.getPositionInfo({
        category,
        limit: 200,
        symbol,
        ...(cursor ? { cursor } : {}),
      }),
    )
      .then(async (result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (result.ok) {
          const positions: PositionInfo[] = []
          for (const p of result.list.filter(
            (pos) => pos.positionStatus === 'Normal',
          )) {
            positions.push(await this.convertPosition(p))
          }
          return this.returnGood<PositionInfo[]>(timeProfile)(positions)
        }
        return this.handleBybitErrors(
          this.futures_getPositions,
          symbol,
          this.endProfilerTime(timeProfile, 'exchange'),
        )(new BybitError(result.retMsg, result.retCode))
      })
      .catch(
        this.handleBybitErrors(
          this.futures_getPositions,
          symbol,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async futures_getCandles(
    symbol: string,
    interval: ExchangeIntervals,
    from?: number,
    to?: number,
    _countData?: number,
  ) {
    return this.getCandles(symbol, interval, from, to, _countData)
  }

  async futures_getAllPrices() {
    return this.getAllPrices()
  }

  async futures_changeMarginType(
    symbol: string,
    margin: MarginType,
    leverage: number,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<MarginType>> {
    if (!this.futures) {
      return this.errorFutures(timeProfile)
    }
    const accountType = await this.getAccountType()
    timeProfile =
      (await this.checkLimits(
        'futures_changeMarginType',
        'get',
        timeProfile,
      )) || timeProfile
    if (accountType.data === 1 || (this.coinm && accountType.data < 5)) {
      // This endpoint takes one leverage for both sides. On a symbol that already
      // is isolated in hedge mode there is nothing to switch, and the call could
      // only overwrite the other side's.
      if (margin === MarginType.ISOLATED) {
        const rows = await this.isolatedHedgeRows(symbol).catch(() => null)
        if (rows?.long && rows?.short) {
          return this.returnGood<MarginType>(timeProfile)(margin)
        }
      }
      timeProfile = this.startProfilerTime(timeProfile, 'exchange')
      return await this.client
        .switchIsolatedMargin({
          category:
            this.getCategory() as SwitchIsolatedMarginParamsV5['category'],
          symbol,
          tradeMode: margin === MarginType.CROSSED ? 0 : 1,
          buyLeverage: `${leverage}`,
          sellLeverage: `${leverage}`,
        })
        .then(async (result) => {
          timeProfile = this.endProfilerTime(timeProfile, 'exchange')
          if (result.retMsg === 'OK') {
            return this.returnGood<MarginType>(timeProfile)(margin)
          }
          if (result.retMsg === 'Cross/isolated margin mode is not modified') {
            return this.returnGood<MarginType>(timeProfile)(margin)
          }
          return this.handleBybitErrors(
            this.futures_changeMarginType,
            symbol,
            margin,
            leverage,
            this.endProfilerTime(timeProfile, 'exchange'),
          )(new BybitError(result.retMsg, result.retCode))
        })
        .catch(
          this.handleBybitErrors(
            this.futures_changeMarginType,
            symbol,
            margin,
            leverage,
            this.endProfilerTime(timeProfile, 'exchange'),
          ),
        )
    }
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .setMarginMode(
        //@ts-ignore
        margin === MarginType.CROSSED ? 'REGULAR_MARGIN' : 'ISOLATED_MARGIN',
      )
      .then(async (result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (result.retCode === 0) {
          return this.returnGood<MarginType>(timeProfile)(margin)
        }
        return this.handleBybitErrors(
          this.futures_changeMarginType,
          symbol,
          margin,
          leverage,
          this.endProfilerTime(timeProfile, 'exchange'),
        )(new BybitError(result.retMsg, result.retCode))
      })
      .catch(
        this.handleBybitErrors(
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
    if (!this.futures) {
      return this.errorFutures(timeProfile)
    }

    timeProfile =
      (await this.checkLimits('futures_getHedge', 'get', timeProfile)) ||
      timeProfile
    let symbol = _symbol
    const category = this.getCategory()
    if (!symbol) {
      const all = await this.getAllExchangeInfo()
      if (all.status === StatusEnum.notok) {
        return all
      }
      symbol = (
        !this.usdm
          ? all.data
              .filter((p) => p.type === 'InverseFutures')
              .map((p) => p.pair)
          : all.data
              .filter((p) => p.type === 'LinearPerpetual')
              .map((p) => p.pair)
      )[0]
    }
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .getPositionInfo({ category, symbol })
      .then(async (result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (result.retMsg === 'OK') {
          return this.returnGood<boolean>(timeProfile)(
            result.result.list[0].positionIdx !== 0,
          )
        }
        return this.handleBybitErrors(
          this.futures_getHedge,
          _symbol,
          this.endProfilerTime(timeProfile, 'exchange'),
        )(new BybitError(result.retMsg, result.retCode))
      })
      .catch(
        this.handleBybitErrors(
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
    if (!this.futures) {
      return this.errorFutures(timeProfile)
    }
    timeProfile =
      (await this.checkLimits('futures_setHedge', 'get', timeProfile)) ||
      timeProfile
    if (this.coinm) {
      const all = await this.getAllExchangeInfo()
      if (all.status === StatusEnum.notok) {
        return all
      }
      const base = new Set(
        all.data
          .filter((e) => e.type === 'InverseFutures')
          .map((e) => e.baseAsset.name),
      )
      let requestResult = true
      let message = ''
      let code = 0
      timeProfile = this.startProfilerTime(timeProfile, 'exchange')
      for (const b of base) {
        this.client
          .switchPositionMode({
            coin: b,
            category: 'inverse',
            mode: value ? 3 : 0,
          })
          .then((res) => {
            if (res.retMsg !== 'OK') {
              requestResult = false
              message = res.retMsg
              code = res.retCode
            }
          })
      }
      timeProfile = this.endProfilerTime(timeProfile, 'exchange')
      if (requestResult) {
        return this.returnGood<boolean>(timeProfile)(value)
      }
      return this.returnBad(timeProfile)(new BybitError(message, code))
    }
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .switchPositionMode({
        coin: 'USDT',
        category: 'linear',
        mode: value ? 3 : 0,
      })
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (res.retCode === 0) {
          return this.returnGood<boolean>(timeProfile)(value)
        }
        return this.handleBybitErrors(
          this.futures_setHedge,
          value,
          this.endProfilerTime(timeProfile, 'exchange'),
        )(new BybitError(res.retMsg, res.retCode))
      })
      .catch(
        this.handleBybitErrors(
          this.futures_setHedge,
          value,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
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

  async getAccountMargin(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<AccountMarginModeV5>> {
    if (this.marginMode) {
      return this.returnGood<AccountMarginModeV5>(timeProfile)(this.marginMode)
    }
    timeProfile =
      (await this.checkLimits('getAccountMargin', 'get', timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .getAccountInfo()
      .then((account) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (account.retMsg === 'OK') {
          this.marginMode = account.result.marginMode
          this.accountType = account.result.unifiedMarginStatus
          return this.returnGood<AccountMarginModeV5>(timeProfile)(
            account.result.marginMode,
          )
        }
        return this.handleBybitErrors(
          this.getAccountMargin,
          this.endProfilerTime(timeProfile, 'exchange'),
        )(new BybitError(account.retMsg, account.retCode))
      })
      .catch(
        this.handleBybitErrors(
          this.getAccountMargin,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /**
   * Same GET /v5/user/query-api call getApiPermission() already makes, read for
   * the question it never asked: can this key withdraw? It also carries `ips`,
   * the key's IP allowlist. Both go to the caller as facts — no rejection here.
   */
  override async getKeyPermissions(): Promise<KeyPermissions> {
    return this.client
      .getQueryApiKey()
      .then((account) => {
        if (account.retCode !== 0) {
          return unknownPermissions(
            `Bybit query-api returned ${account.retCode}: ${account.retMsg}`,
          )
        }
        return (
          parseBybitApiKey(account.result) ??
          unknownPermissions('Unrecognised Bybit query-api response')
        )
      })
      .catch((e) =>
        unknownPermissions(`Bybit query-api failed: ${e?.message ?? e}`),
      )
  }

  async getApiPermission(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<boolean>> {
    timeProfile =
      (await this.checkLimits('getApiPermission', 'get', timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .getQueryApiKey()
      .then((account) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (account.retCode === 0) {
          const readWrite = `${account.result.readOnly}` === '0'
          const permissions = this.futures
            ? (account.result.permissions.ContractTrade.includes('Order') &&
                account.result.permissions.ContractTrade.includes(
                  'Position',
                )) ||
              account.result.permissions.Options.includes('OptionsTrade')
            : account.result.permissions.Spot.includes('SpotTrade')
          const result = readWrite && permissions
          if (result) {
            return this.returnGood<boolean>(timeProfile)(true)
          }
          return this.returnBad(timeProfile)(
            new BybitError('Check permissions', 0),
          )
        }
        return this.handleBybitErrors(
          this.getApiPermission,
          this.endProfilerTime(timeProfile, 'exchange'),
        )(new BybitError(account.retMsg, account.retCode))
      })
      .catch(
        this.handleBybitErrors(
          this.getApiPermission,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async getAccountType(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<number>> {
    if (this.accountType) {
      return this.returnGood<number>(timeProfile)(this.accountType)
    }
    timeProfile =
      (await this.checkLimits('getAccountType', 'get', timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .getAccountInfo()
      .then((account) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (account.retMsg === 'OK') {
          this.marginMode = account.result.marginMode
          this.accountType = account.result.unifiedMarginStatus
          return this.returnGood<number>(timeProfile)(
            account.result.unifiedMarginStatus,
          )
        }
        return this.handleBybitErrors(
          this.getAccountType,
          this.endProfilerTime(timeProfile, 'exchange'),
        )(new BybitError(account.retMsg, account.retCode))
      })
      .catch(
        this.handleBybitErrors(
          this.getAccountType,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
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

  private getCategory(): CategoryV5 {
    return this.futures ? (this.usdm ? 'linear' : 'inverse') : 'spot'
  }

  private async getBybitOrder(
    {
      category,
      orderId,
      symbol,
      newClientOrderId,
    }: {
      category: CategoryV5
      orderId: string
      symbol: string
      newClientOrderId: string
    },
    tries = 0,
    cancel = false,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<
    BaseReturn<APIResponseV3WithTime<CategoryCursorListV5<AccountOrderV5[]>>>
  > {
    timeProfile.attempts = tries + 1
    if (tries === 0) {
      await sleep(100)
    }
    timeProfile =
      (await this.checkLimits('getOrder', 'get', timeProfile)) || timeProfile
    const order =
      (cancel && tries > 2) || (!cancel && tries >= 4)
        ? await this.client.getHistoricOrders({
            orderId,
            category,
            symbol,
          })
        : await this.client.getActiveOrders({
            orderId,
            category,
            symbol,
          })
    if (order.retMsg !== 'OK') {
      return this.handleBybitErrors(
        this.getBybitOrder,
        {
          category,
          symbol,
          orderId,
          newClientOrderId,
        },
        tries,
        cancel,
        this.endProfilerTime(timeProfile, 'exchange'),
      )(new BybitError(order.retMsg, order.retCode))
    }
    if (order.result.list.length === 0) {
      if (tries < 5) {
        const sleepTime = tries <= 2 ? 500 : tries === 3 ? 1000 : 3000
        Logger.warn(
          `Cannot find BYBIT order ${newClientOrderId} ${orderId} after execution. Sleep ${
            sleepTime / 1000
          }s`,
        )
        await sleep(sleepTime)
        return this.getBybitOrder(
          { category, orderId, newClientOrderId, symbol },
          tries + 1,
          cancel,
          this.endProfilerTime(timeProfile, 'exchange'),
        )
      } else {
        return this.returnBad(timeProfile)(
          new BybitError('Order not found after execution', 0),
        )
      }
    }
    return this.returnGood<
      APIResponseV3WithTime<CategoryCursorListV5<AccountOrderV5[]>>
    >(timeProfile)(order)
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
      (await this.checkLimits('cancelOrder', 'post', timeProfile)) ||
      timeProfile
    const { newClientOrderId, symbol } = order
    const category = this.getCategory()
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .cancelOrder({
        orderLinkId: newClientOrderId,
        category,
        symbol,
      })
      .then(async (res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (res.retMsg === 'OK') {
          await sleep(100)
          await this.checkLimits('getOrder', 'get', timeProfile)
          const order = await this.getBybitOrder(
            {
              category,
              orderId: res.result.orderId,
              symbol,
              newClientOrderId,
            },
            0,
            true,
          )
          if (order.status === StatusEnum.notok) {
            return order
          }
          return this.returnGood<CommonOrder>(timeProfile)(
            await this.convertOrder(order.data.result.list[0]),
          )
        }
        return this.handleBybitErrors(
          this.cancelOrder,
          order,
          this.endProfilerTime(timeProfile, 'exchange'),
        )(new BybitError(res.retMsg, res.retCode))
      })
      .catch(
        this.handleBybitErrors(
          this.cancelOrder,
          order,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async cancelOrderByOrderIdAndSymbol(
    order: { symbol: string; orderId: string },
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<CommonOrder>> {
    timeProfile =
      (await this.checkLimits('cancelOrder', 'post', timeProfile)) ||
      timeProfile
    const { orderId, symbol } = order
    const category = this.getCategory()
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .cancelOrder({ orderId, symbol, category })
      .then(async (res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (res.retMsg === 'OK') {
          await this.checkLimits('getOrder', 'get', timeProfile)
          const order = await this.client.getActiveOrders({
            orderId: res.result.orderId,
            category,
            symbol,
          })
          if (order.retMsg !== 'OK') {
            return this.returnBad(timeProfile)(
              new BybitError(res.retMsg, res.retCode),
            )
          }
          return this.returnGood<CommonOrder>(timeProfile)(
            await this.convertOrder(order.result.list[0]),
          )
        }
        return this.handleBybitErrors(
          this.cancelOrderByOrderIdAndSymbol,
          order,
          this.endProfilerTime(timeProfile, 'exchange'),
        )(new BybitError(res.retMsg, res.retCode))
      })
      .catch(
        this.handleBybitErrors(
          this.cancelOrderByOrderIdAndSymbol,
          order,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /** Get exchange info for all pairs
   * @return {Promise<BaseReturn<(ExchangeInfo & {pair: string})[]>>} Exchange info about all pair
   */
  async getAllExchangeInfo(
    timeProfile = this.getEmptyTimeProfile(),
    cursor?: string,
    bybitHost?: BybitHost,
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
    const opt = {
      key: this.key ?? '',
      secret: this.secret ?? '',
      testnet: process.env.ENV === 'sandbox',
      recv_window: 30000,
      baseUrl: bybitHostMap[bybitHost ?? BybitHost.com] || bybitHostMap.com,
    }
    const cl = new BybitClient(opt)
    timeProfile =
      (await this.checkLimits('getAllExchangeInfo', 'get', timeProfile)) ||
      timeProfile
    const category = this.getCategory()
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    const result: Map<string, ExchangeInfo & { pair: string }> = new Map()
    for (const status of (this.futures
      ? ['Trading', 'PreLaunch']
      : ['Trading']) as InstrumentStatusV5[]) {
      await cl
        .getInstrumentsInfo({ category, cursor, status })
        .then(async (res) => {
          timeProfile = this.endProfilerTime(timeProfile, 'exchange')
          if (res.retMsg === 'OK') {
            let more = []
            if (res.result.nextPageCursor) {
              more =
                (
                  await this.getAllExchangeInfo(
                    timeProfile,
                    res.result.nextPageCursor,
                    bybitHost,
                  )
                )?.data ?? []
            }
            ;(res.result.category === category ? res.result.list : [])
              .map((s) => {
                if (category === 'spot') {
                  const d = s as SpotInstrumentInfoV5
                  const { basePrecision } = d.lotSizeFilter
                  return {
                    pair: d.symbol,
                    // Authoritative class from Bybit `symbolType` (undefined =>
                    // main-app defaults to crypto). No heuristics.
                    assetClass: bybitAssetClass(
                      (d as unknown as { symbolType?: string }).symbolType,
                    ),
                    maxOrders: 500,
                    baseAsset: {
                      name: d.baseCoin,
                      minAmount: parseFloat(d.lotSizeFilter.minOrderQty),
                      maxAmount: parseFloat(d.lotSizeFilter.maxOrderQty),
                      step: parseFloat(basePrecision),
                      maxMarketAmount: parseFloat(d.lotSizeFilter.maxOrderQty),
                    },
                    quoteAsset: {
                      name: d.quoteCoin,
                      minAmount:
                        d.quoteCoin === 'USDC' || d.quoteCoin === 'USDT'
                          ? 1
                          : parseFloat(d.lotSizeFilter.minOrderAmt),
                    },
                    priceAssetPrecision: this.getPricePrecision(
                      d.priceFilter.tickSize,
                    ),
                  }
                } else {
                  const d = s as LinearInverseInstrumentInfoV5
                  const inverse = category === 'inverse'
                  return {
                    pair: d.symbol,
                    // Authoritative class from Bybit `symbolType` (linear perps
                    // tag tokenized equities `stock` and oil/metals `commodity`).
                    assetClass: bybitAssetClass(
                      (d as unknown as { symbolType?: string }).symbolType,
                    ),
                    maxOrders: 500,
                    baseAsset: {
                      name: d.baseCoin,
                      minAmount: inverse
                        ? 0.00000001
                        : parseFloat(d.lotSizeFilter.minOrderQty),
                      maxAmount: parseFloat(d.lotSizeFilter.maxOrderQty),
                      // Contracts take far less in one market order.
                      maxMarketAmount: parseFloat(
                        d.lotSizeFilter.maxMktOrderQty ||
                          d.lotSizeFilter.maxOrderQty,
                      ),
                      step: inverse
                        ? 0.00000001
                        : parseFloat(d.lotSizeFilter.qtyStep),
                    },
                    quoteAsset: {
                      name: d.quoteCoin,
                      minAmount: !inverse
                        ? 0
                        : //@ts-ignore
                          1 /* +`${d.lotSizeFilter.minNotionalValue || 1}` */,
                    },
                    priceAssetPrecision: this.getPricePrecision(
                      d.priceFilter.tickSize,
                    ),
                    type: d.contractType,
                    // `deliveryTime` is "0" on perpetuals.
                    deliveryTime: datedDeliveryTime(d.deliveryTime),
                    maxLeverage: d.leverageFilter.maxLeverage,
                    stepLeverage: d.leverageFilter.leverageStep,
                    minLeverage: d.leverageFilter.minLeverage,
                  }
                }
              })
              .concat(more)
              .forEach((p) => result.set(p.pair, p))
            return
          } else {
            return this.handleBybitErrors(
              this.getAllExchangeInfo,
              this.endProfilerTime(timeProfile, 'exchange'),
              cursor,
              bybitHost,
            )(new BybitError(res.retMsg, res.retCode))
          }
        })
        .catch(
          this.handleBybitErrors(
            this.getAllExchangeInfo,
            this.endProfilerTime(timeProfile, 'exchange'),
            cursor,
            bybitHost,
          ),
        )
    }
    if (!bybitHost && !this.futures) {
      const euPairs = await this.getAllExchangeInfo(
        timeProfile,
        undefined,
        BybitHost.eu,
      )
      if (euPairs.status === StatusEnum.ok) {
        euPairs.data.forEach((p) => {
          const get = result.get(p.pair)
          if (get) {
            if (p.baseAsset.minAmount > get.baseAsset.minAmount) {
              get.baseAsset.minAmount = p.baseAsset.minAmount
              get.baseAsset.step = p.baseAsset.step
            }
            if (p.quoteAsset.minAmount > get.quoteAsset.minAmount) {
              get.quoteAsset.minAmount = p.quoteAsset.minAmount
            }
            if (p.priceAssetPrecision < get.priceAssetPrecision) {
              get.priceAssetPrecision = p.priceAssetPrecision
            }
            result.set(p.pair, get)
          }
        })
      }
    }
    return this.returnGood<(ExchangeInfo & { pair: string })[]>(timeProfile)([
      ...result.values(),
    ])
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
      (await this.checkLimits('getAllOpenOrders', 'get', timeProfile)) ||
      timeProfile
    const input: { symbol?: string; category: CategoryV5 } = {
      symbol,
      category: this.getCategory(),
    }
    if (!symbol) {
      delete input.symbol
    }
    if (this.futures && !input.symbol && input.category === 'linear') {
      const allPairs = await this.getAllExchangeInfo()
      if (allPairs.status === StatusEnum.notok) {
        return allPairs
      }
      const coins = new Set(allPairs.data.map((p) => p.quoteAsset.name))
      const resultOrders: CommonOrder[] = []
      let count = 0
      timeProfile = this.startProfilerTime(timeProfile, 'exchange')
      for (const c of coins) {
        // Every page of every settle coin, or the whole read fails: a short
        // list stamped OK makes an order past the first page look gone.
        const failed = await this.readAllPages((cursor) =>
          this.client.getActiveOrders({
            ...input,
            settleCoin: c,
            limit: 50,
            ...(cursor ? { cursor } : {}),
          }),
        )
          .then(async (orders) => {
            if (orders.ok) {
              count += orders.list.length
              if (returnOrders) {
                for (const o of orders.list) {
                  resultOrders.push(await this.convertOrder(o))
                }
              }
              return null
            }
            return this.handleBybitErrors<BaseReturn<CommonOrder[] | number>>(
              this.getAllOpenOrders,
              symbol,
              returnOrders,
              this.endProfilerTime(timeProfile, 'exchange'),
            )(new BybitError(orders.retMsg, orders.retCode))
          })
          .catch(
            this.handleBybitErrors<BaseReturn<CommonOrder[] | number>>(
              this.getAllOpenOrders,
              symbol,
              returnOrders,
              this.endProfilerTime(timeProfile, 'exchange'),
            ),
          )
        if (failed) {
          return failed
        }
      }
      timeProfile = this.endProfilerTime(timeProfile, 'exchange')
      if (returnOrders) {
        return this.returnGood<CommonOrder[]>(timeProfile)(resultOrders)
      }
      return this.returnGood<number>(timeProfile)(count)
    }
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.readAllPages((cursor) =>
      this.client.getActiveOrders({
        ...input,
        limit: 50,
        ...(cursor ? { cursor } : {}),
      }),
    )
      .then(async (orders) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (orders.ok) {
          if (returnOrders) {
            const convertedOrders: CommonOrder[] = []
            for (const o of orders.list) {
              const data = await this.convertOrder(o)
              convertedOrders.push(data)
            }
            return this.returnGood<CommonOrder[]>(timeProfile)(convertedOrders)
          }
          return this.returnGood<number>(timeProfile)(orders.list.length)
        }
        return this.handleBybitErrors(
          this.getAllOpenOrders,
          symbol,
          returnOrders,
          this.endProfilerTime(timeProfile, 'exchange'),
        )(new BybitError(orders.retMsg, orders.retCode))
      })
      .catch(
        this.handleBybitErrors<BaseReturn<CommonOrder[] | number>>(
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
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .getPrivate('/v5/account/fee-rate', { category: this.getCategory() })
      .then(
        async (
          fees: APIResponseV3WithTime<{
            list: FeeRateV5[]
          }>,
        ) => {
          timeProfile = this.endProfilerTime(timeProfile, 'exchange')
          if (fees.retMsg === 'OK') {
            const data = fees.result.list.map((t) => ({
              pair: t.symbol,
              maker: +t.makerFeeRate,
              taker: +t.takerFeeRate,
            }))
            return this.returnGood<(UserFee & { pair: string })[]>(timeProfile)(
              data,
            )
          }
          return this.handleBybitErrors(
            this.getAllUserFees,
            this.endProfilerTime(timeProfile, 'exchange'),
          )(new BybitError(fees.retMsg, fees.retCode))
        },
      )
      .catch(
        this.handleBybitErrors(
          this.getAllUserFees,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /**
   * The unified account as Bybit reports it, for one spot symbol and side
   * (spec 073). Read calls only. Any call that fails fails the whole read, with
   * the call named in the reason, so a partial answer never looks complete.
   */
  override async getVenueAccount(
    symbol?: string,
    side?: string,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<VenueAccount>> {
    const asked = venueAccountRequest(symbol, side)
    if (!asked) {
      return this.returnBad(
        timeProfile,
        [],
      )(new Error('A spot symbol and a side (Buy or Sell) are required'))
    }
    let step = ''
    const read = async <T>(
      name: string,
      call: () => Promise<{ retCode: number; retMsg: string; result: T }>,
    ) => {
      step = name
      await this.checkLimits(name, 'get')
      const res = await call()
      if (res.retCode !== 0) {
        throw new BybitError(res.retMsg, res.retCode)
      }
      return res
    }
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    try {
      const { result: info } = await read('getAccountInfo', () =>
        this.client.getAccountInfo(),
      )
      const { result: wallet } = await read('getWalletBalance', () =>
        this.client.getWalletBalance({ accountType: 'UNIFIED', coin: 'USDT' }),
      )
      const account = wallet.list?.find((a) => a.accountType === 'UNIFIED')
      if (!account) {
        throw new BybitError('No unified account returned', -1)
      }
      const { result: limit } = await read('getSpotBorrowCheck', () =>
        this.client.getSpotBorrowCheck(asked.symbol, asked.side),
      )
      const positions: VenueAccountPosition[] = []
      for (const settleCoin of VENUE_ACCOUNT_SETTLE_COINS) {
        const pages = await this.readAllPages((cursor) =>
          read('getPositionInfo', () =>
            this.client.getPositionInfo({
              category: 'linear',
              limit: 200,
              settleCoin,
              ...(cursor ? { cursor } : {}),
            }),
          ),
        )
        if (!pages.ok) {
          throw new BybitError(pages.retMsg, pages.retCode)
        }
        positions.push(...venueAccountPositions(pages.list, settleCoin))
      }
      return this.returnGood<VenueAccount>(
        this.endProfilerTime(timeProfile, 'exchange'),
      )({
        time: Date.now(),
        marginMode: info.marginMode ?? null,
        unifiedMarginStatus: info.unifiedMarginStatus ?? null,
        totalAvailableBalance: account.totalAvailableBalance || null,
        usdt: venueAccountUsdt(account.coin?.find((c) => c.coin === 'USDT')),
        spotLimit: venueAccountSpotLimit(limit),
        positions,
      })
    } catch (e) {
      const failed = Object.assign(
        new BybitError(`${step}: ${e?.message ?? e}`, e?.code),
        { response: e?.response },
      )
      return this.handleBybitErrors<BaseReturn<VenueAccount>>(
        this.getVenueAccount,
        symbol,
        side,
        this.endProfilerTime(timeProfile, 'exchange'),
      )(failed)
    }
  }

  /** Bybit get balance
   * get user account info from bybit and look for necessary balances
   *
   * @returns {Promise<BaseReturn<FreeAsset>>}
   */
  async getBalance(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<FreeAsset>> {
    const accountType = await this.getAccountType()
    if (accountType.status === StatusEnum.notok) {
      return accountType
    }
    timeProfile =
      (await this.checkLimits('getBalance', 'get', timeProfile)) || timeProfile
    const accType =
      accountType.data >= 5
        ? 'UNIFIED'
        : accountType.data === 1
          ? this.futures
            ? 'CONTRACT'
            : 'SPOT'
          : this.futures
            ? this.usdm
              ? 'UNIFIED'
              : 'CONTRACT'
            : 'UNIFIED'
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .getWalletBalance({
        accountType: accType,
      })
      .then((balances) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (balances.retMsg === 'OK') {
          return this.returnGood<FreeAsset>(timeProfile)(
            balances.result.list
              .filter((acc) => acc.accountType === accType)
              .flatMap((balance) =>
                balance.coin.map((b) => {
                  const committed =
                    parseFloat(b.locked || '0') +
                    parseFloat(b.totalOrderIM || '0') +
                    parseFloat(b.totalPositionIM || '0')
                  const raw =
                    accountType.data === 1 && !this.futures
                      ? parseFloat(b.free || '0')
                      : parseFloat(b.walletBalance || '0') - committed
                  // Unified accounts: the venue checks a new order against the
                  // account's `totalAvailableBalance`, which nets out open
                  // positions' unrealized loss; `raw` does not. Cap (never
                  // raise) and let `locked` take the rest (spec 052).
                  const cap = unifiedSpendableCap(balance, b)
                  const free = Number.isFinite(cap)
                    ? Math.max(Math.min(raw, cap), 0)
                    : raw
                  return {
                    asset: b.coin,
                    free,
                    locked: committed + (raw - free),
                  }
                }),
              ),
          )
        }
        return this.handleBybitErrors(
          this.getBalance,
          this.endProfilerTime(timeProfile, 'exchange'),
        )(new BybitError(balances.retMsg, balances.retCode))
      })
      .catch(
        this.handleBybitErrors(
          this.getBalance,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /**
   * Pooled collateral in USD for a linear connection on a unified account in
   * cross margin (see {@link pooledMarginFromBybit}); `null` for spot, inverse,
   * isolated or portfolio margin and classic accounts.
   *
   * The margin mode is read for the call: the instance's cached mode can be
   * older than a change made on the venue. Callers ask only after their own
   * per-coin check has come up short.
   */
  override async getMarginAvailableUsd(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<number | null>> {
    if (!this.usdm) {
      return this.returnGood<number | null>(timeProfile)(null)
    }
    timeProfile =
      (await this.checkLimits('getAccountInfo', 'get', timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    try {
      const info = await this.client.getAccountInfo()
      if (info.retCode !== 0) {
        throw new BybitError(info.retMsg, info.retCode)
      }
      if (info.result.marginMode !== 'REGULAR_MARGIN') {
        return this.returnGood<number | null>(
          this.endProfilerTime(timeProfile, 'exchange'),
        )(null)
      }
      await this.checkLimits('getBalance', 'get')
      const wallet = await this.client.getWalletBalance({
        accountType: 'UNIFIED',
      })
      if (wallet.retCode !== 0) {
        throw new BybitError(wallet.retMsg, wallet.retCode)
      }
      return this.returnGood<number | null>(
        this.endProfilerTime(timeProfile, 'exchange'),
      )(
        pooledMarginFromBybit(
          info.result,
          wallet.result.list?.find((a) => a.accountType === 'UNIFIED'),
        ),
      )
    } catch (e) {
      return this.handleBybitErrors<BaseReturn<number | null>>(
        this.getMarginAvailableUsd,
        this.endProfilerTime(timeProfile, 'exchange'),
      )(e)
    }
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

  /**
   * Look an order up by our client order id: active orders first, then order
   * history.
   *
   * `since` is when the caller tried to place the order (epoch ms). Without it
   * an order found in neither list is NOT reported as absent: with no time
   * range Bybit's history covers only the last 7 days, so an order that filled
   * earlier is in neither answer. With it, history is searched in 7-day windows
   * back to `since`, and only when every window answered empty is the order
   * reported as `Order not found`. See {@link bybitHistoryWindows}.
   */
  async getOrder(
    data: {
      symbol: string
      newClientOrderId: string
      since?: number
    },
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<CommonOrder>> {
    timeProfile =
      (await this.checkLimits('getOrder', 'get', timeProfile)) || timeProfile
    const { newClientOrderId, symbol } = data
    const category = this.getCategory()
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .getActiveOrders({ category, orderLinkId: newClientOrderId, symbol })
      .then(async (res) => {
        if (res.retMsg === 'OK') {
          if (res.result.list.length === 0) {
            await sleep(500)
            let getOld = await this.client.getHistoricOrders({
              category,
              orderLinkId: newClientOrderId,
            })
            let historyFailure: { retMsg: string; retCode: number } | undefined
            if (getOld.retMsg === 'OK') {
              if (getOld.result.list.length) {
                timeProfile = this.endProfilerTime(timeProfile, 'exchange')
                return this.returnGood<CommonOrder>(timeProfile)(
                  await this.convertOrder(getOld.result.list[0]),
                )
              }
              await sleep(1500)
              getOld = await this.client.getHistoricOrders({
                category,
                orderLinkId: newClientOrderId,
              })
              if (getOld.retMsg === 'OK') {
                if (getOld.result.list.length) {
                  timeProfile = this.endProfilerTime(timeProfile, 'exchange')
                  return this.returnGood<CommonOrder>(timeProfile)(
                    await this.convertOrder(getOld.result.list[0]),
                  )
                }
                // Empty in active orders and in the default 7-day history.
                // Only an answer when history was searched back to the
                // order's placement; otherwise fall through to the error.
                const older = await this.searchOrderHistorySince(
                  category,
                  newClientOrderId,
                  data.since,
                  timeProfile,
                )
                timeProfile = older.timeProfile
                if (older.order) {
                  timeProfile = this.endProfilerTime(timeProfile, 'exchange')
                  return this.returnGood<CommonOrder>(timeProfile)(
                    await this.convertOrder(older.order),
                  )
                }
                if (older.complete) {
                  return this.returnBad(
                    this.endProfilerTime(timeProfile, 'exchange'),
                  )(new Error(bybitOrderNotFoundReason))
                }
                historyFailure = older.failure
              }
            }
            return this.handleBybitErrors(
              this.getOrder,
              data,
              this.endProfilerTime(timeProfile, 'exchange'),
            )(
              new BybitError(
                (historyFailure ?? getOld).retMsg,
                (historyFailure ?? getOld).retCode,
              ),
            )
          }
          timeProfile = this.endProfilerTime(timeProfile, 'exchange')
          return this.returnGood<CommonOrder>(timeProfile)(
            await this.convertOrder(res.result.list[0]),
          )
        }
        return this.handleBybitErrors(
          this.getOrder,
          data,
          this.endProfilerTime(timeProfile, 'exchange'),
        )(new BybitError(res.retMsg, res.retCode))
      })
      .catch(
        this.handleBybitErrors(
          this.getOrder,
          data,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /**
   * Search order history for `orderLinkId` over the windows
   * {@link bybitHistoryWindows} gives for `since`, after the default 7-day
   * query already came back empty.
   *
   * `complete` is true only when every window answered with retCode 0 and an
   * empty list, i.e. Bybit was asked about the order's whole life and holds no
   * record of it. A failed window stops the search and is returned as
   * `failure`, so the caller reports the venue's error rather than "not found".
   */
  private async searchOrderHistorySince(
    category: CategoryV5,
    orderLinkId: string,
    since: number | undefined,
    timeProfile: TimeProfile,
  ): Promise<{
    order?: AccountOrderV5
    complete: boolean
    failure?: { retMsg: string; retCode: number }
    timeProfile: TimeProfile
  }> {
    const windows = bybitHistoryWindows(since, Date.now())
    if (!windows) return { complete: false, timeProfile }
    for (const w of windows) {
      timeProfile =
        (await this.checkLimits('getOrder', 'get', timeProfile)) || timeProfile
      const res = await this.client.getHistoricOrders({
        category,
        orderLinkId,
        startTime: w.startTime,
        endTime: w.endTime,
      })
      if (res.retCode !== 0) {
        return {
          complete: false,
          failure: { retMsg: res.retMsg, retCode: res.retCode },
          timeProfile,
        }
      }
      if (res.result?.list?.length) {
        return { order: res.result.list[0], complete: false, timeProfile }
      }
    }
    return { complete: true, timeProfile }
  }

  /** Get user fee for given pair
   * @param {string} _symbol symbol to look for
   * @return {Promise<BaseReturn<UserFee>>} maker and taker fee for given symbol
   */
  async getUserFees(symbol: string): Promise<BaseReturn<UserFee>> {
    const all = await this.getAllUserFees()
    if (all.status === StatusEnum.notok) {
      return all
    }
    return this.returnGood<UserFee>(all.timeProfile)(
      all.data.find((a) => a.pair === symbol) ?? {
        pair: symbol,
        maker: this.makerFee,
        taker: this.takerFee,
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
      (await this.checkLimits('latestPrice', 'get', timeProfile)) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return (
      this.client
        //@ts-ignore
        .getTickers({ category: this.getCategory(), symbol })
        .then((price) => {
          timeProfile = this.endProfilerTime(timeProfile, 'exchange')
          if (price.retMsg === 'OK') {
            return this.returnGood<number>(timeProfile)(
              parseFloat(price.result.list[0]?.lastPrice || '0'),
            )
          }
          return this.handleBybitErrors(
            this.latestPrice,
            symbol,
            this.endProfilerTime(timeProfile, 'exchange'),
          )(new BybitError(price.retMsg, price.retCode))
        })
        .catch(
          this.handleBybitErrors(
            this.latestPrice,
            symbol,
            this.endProfilerTime(timeProfile, 'exchange'),
          ),
        )
    )
  }

  /** Best bid / best ask for a pair from the category's ticker */
  async bookTicker(
    symbol: string,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<BookTicker>> {
    timeProfile =
      (await this.checkLimits('bookTicker', 'get', timeProfile)) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return (
      this.client
        //@ts-ignore
        .getTickers({ category: this.getCategory(), symbol })
        .then((res) => {
          timeProfile = this.endProfilerTime(timeProfile, 'exchange')
          if (res.retMsg === 'OK') {
            const row = (res.result?.list ?? []).find(
              (r: { symbol: string }) => r.symbol === symbol,
            ) as { bid1Price?: string; ask1Price?: string } | undefined
            const book = toBookTicker(row?.bid1Price, row?.ask1Price)
            if (!book) {
              return this.returnBad(timeProfile)(noBookTicker(symbol))
            }
            return this.returnGood<BookTicker>(timeProfile)(book)
          }
          return this.handleBybitErrors(
            this.bookTicker,
            symbol,
            this.endProfilerTime(timeProfile, 'exchange'),
          )(new BybitError(res.retMsg, res.retCode))
        })
        .catch(
          this.handleBybitErrors(
            this.bookTicker,
            symbol,
            this.endProfilerTime(timeProfile, 'exchange'),
          ),
        )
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
      (await this.checkLimits('openOrder', 'post', timeProfile)) || timeProfile
    const {
      symbol,
      side,
      quantity,
      price,
      newClientOrderId,
      type,
      reduceOnly,
      positionSide,
    } = order
    const category = this.getCategory()
    const request: OrderParamsV5 = {
      symbol: symbol,
      side: side === 'BUY' ? 'Buy' : 'Sell',
      qty: `${quantity}`,
      orderLinkId: newClientOrderId || '',
      orderType: type === 'MARKET' ? 'Market' : 'Limit',
      category,
    }
    if (this.futures && typeof reduceOnly !== 'undefined') {
      request.reduceOnly = reduceOnly
    }
    if (this.futures) {
      request.positionIdx = positionSide
        ? positionSide === PositionSide.LONG
          ? 1
          : positionSide === PositionSide.SHORT
            ? 2
            : 0
        : 0
    }
    if (type === 'LIMIT') {
      request.price = this.convertNumberToString(price)
    }
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.submitOrder(request, timeProfile)
      .then(async (res) => {
        if (res.retMsg.indexOf('position idx not match position mode') !== -1) {
          const reduce = typeof reduceOnly !== 'undefined' ? reduceOnly : false
          const positionIdx =
            request.positionIdx === 0
              ? side === 'BUY' && reduce
                ? 2
                : side === 'BUY' && !reduce
                  ? 1
                  : side === 'SELL' && reduce
                    ? 1
                    : 2
              : 0
          if (positionIdx !== request.positionIdx) {
            await this.checkLimits('openOrder', 'post', timeProfile)
            res = await this.submitOrder(
              { ...request, positionIdx },
              timeProfile,
            )
            timeProfile = this.endProfilerTime(timeProfile, 'exchange')
          }
        }
        if (res.retMsg === 'OK') {
          const { orderId } = res.result
          timeProfile = this.endProfilerTime(timeProfile, 'exchange')
          try {
            const order = await this.getBybitOrder({
              category,
              orderId,
              symbol,
              newClientOrderId,
            })
            if (order.status === StatusEnum.notok) {
              return order
            }
            return this.returnGood<CommonOrder>(timeProfile)(
              await this.convertOrder(order.data.result.list[0]),
            )
          } catch (e) {
            Logger.warn(
              `Bybit error after place order ${newClientOrderId} ${orderId} ${e?.message}, try again after 2s`,
            )
            await sleep(2000)
            const order = await this.getBybitOrder({
              category,
              orderId,
              symbol,
              newClientOrderId,
            })
            if (order.status === StatusEnum.notok) {
              return order
            }
            return this.returnGood<CommonOrder>(timeProfile)(
              await this.convertOrder(order.data.result.list[0]),
            )
          }
        }
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.handleBybitErrors(
          this.openOrder,
          order,
          this.endProfilerTime(timeProfile, 'exchange'),
        )(new BybitError(res.retMsg, res.retCode))
      })
      .catch(
        this.handleBybitErrors(
          this.openOrder,
          order,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /**
   * Send one order, and send it again while the venue refuses it for the
   * account's order rate (spec 086). A reduce-only market close comes back
   * after about a quarter of a second; any other order after a second, with two
   * more tries than `handleBybitErrors` gives.
   *
   * The same request goes out each time, so its client order id never changes.
   * `attempts` moves once per second waited, so a close gives up no sooner than
   * it did. The last refusal, and any other answer, is returned for the usual
   * handling.
   */
  private async submitOrder(request: OrderParamsV5, timeProfile: TimeProfile) {
    const close = isMarketClose(request)
    const tries = close ? this.retry : this.retry + EXTRA_ORDER_TRIES
    let waited = 0
    let res = await this.orderClient.submitOrder(request)
    while (isOrderRateRefusal(res) && timeProfile.attempts < tries) {
      const delay = close ? closeRetryDelay() : ATTEMPT_MS
      Logger.log(
        `Bybit Too many visits ${close ? 'close ' : ''}wait ${delay}ms ${
          timeProfile.attempts
        } openOrder ${request.orderLinkId} key#${keyFingerprint(this.key)}`,
      )
      this.endProfilerTime(timeProfile, 'exchange')
      await sleep(delay)
      waited += delay
      if (waited >= ATTEMPT_MS) {
        waited -= ATTEMPT_MS
        timeProfile.attempts++
      }
      await this.checkLimits('openOrder', 'post', timeProfile)
      this.startProfilerTime(timeProfile, 'exchange')
      res = await this.orderClient.submitOrder(request)
    }
    return res
  }

  async getCandles(
    symbol: string,
    interval: ExchangeIntervals,
    from?: number,
    to?: number,
    countData?: number,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<CandleResponse[]>> {
    const unsupported = unsupportedInterval('Bybit', interval, timeIntervalMap)
    if (unsupported) {
      return this.returnBad(timeProfile)(unsupported)
    }
    const base = mergedFrom[interval]
    if (base) {
      return readMergedCandles({
        from,
        to,
        maxBars: from && to && !countData ? undefined : countData || 200,
        step: timeIntervalMap[interval],
        baseStep: timeIntervalMap[base],
        pageSize: CANDLE_PAGE_SIZE,
        timeProfile,
        read: (start, end, profile) =>
          this.getCandles(symbol, base, start, end, undefined, profile),
        done: (candles, profile) =>
          this.returnGood<CandleResponse[]>(profile)(candles),
      })
    }
    // A range read with no explicit count walks the venue until the window is
    // covered. Without this the single call below returns one page — the
    // NEWEST 200 bars, because `/v5/market/kline` anchors at `end` — for any
    // range, silently (bug #923, spec 024).
    //
    // `from`/`to` are typed `number` and are NOT numbers at runtime: the
    // controller binds them with `@Query` and no transforming pipe is
    // installed (spec 023 §2.1). The pager is the first code here to ADD to
    // them, and on a string that concatenates, so they are coerced into locals
    // first. Locals, not reassignment: the single-call path below is left
    // passing exactly what it passes today.
    const fromMs = from == null ? from : +from
    const toMs = to == null ? to : +to
    const step = timeIntervalMap[interval]
    if (fromMs && toMs && !countData && step > 0 && toMs > fromMs) {
      try {
        const candles = await pageCandleRange({
          from: fromMs,
          to: toMs,
          step,
          pageSize: CANDLE_PAGE_SIZE,
          fetchPage: async (start, end, limit) => {
            timeProfile =
              (await this.checkLimits('getCandles', 'get', timeProfile)) ||
              timeProfile
            timeProfile = this.startProfilerTime(timeProfile, 'exchange')
            const res = await this.client.getKline({
              category: this.getCategory() as GetKlineParamsV5['category'],
              symbol,
              interval: bybitIntervals[interval],
              start,
              end,
              limit,
            })
            timeProfile = this.endProfilerTime(timeProfile, 'exchange')
            if (res.retMsg !== 'OK') {
              throw new BybitError(res.retMsg, res.retCode)
            }
            return res.result.list.map((k) => ({
              open: k[1],
              close: k[4],
              high: k[2],
              low: k[3],
              time: +k[0],
              volume: k[5],
            }))
          },
        })
        return this.returnGood<CandleResponse[]>(timeProfile)(candles)
      } catch (e) {
        return this.handleBybitErrors(
          this.getCandles,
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
      (await this.checkLimits('getCandles', 'get', timeProfile)) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .getKline({
        category: this.getCategory() as GetKlineParamsV5['category'],
        symbol,
        interval: bybitIntervals[interval],
        start: from,
        end: to,
        limit: countData || 200,
      })
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (res.retMsg === 'OK') {
          return this.returnGood<CandleResponse[]>(timeProfile)(
            res.result.list.map((k) => ({
              open: k[1],
              close: k[4],
              high: k[2],
              low: k[3],
              time: +k[0],
              volume: k[5],
            })),
          )
        }
        return this.handleBybitErrors(
          this.getCandles,
          symbol,
          interval,
          from,
          to,
          countData,
          this.endProfilerTime(timeProfile, 'exchange'),
        )(new BybitError(res.retMsg, res.retCode))
      })
      .catch(
        this.handleBybitErrors(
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
      (await this.checkLimits('getAllPrices', 'get', timeProfile)) ||
      timeProfile
    const category = this.getCategory()
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return (
      this.client
        //@ts-ignore
        .getTickers({ category })
        .then((res) => {
          timeProfile = this.endProfilerTime(timeProfile, 'exchange')
          if (res.retMsg === 'OK') {
            return this.returnGood<AllPricesResponse[]>(timeProfile)(
              (res.result.category === category ? res.result.list : []).map(
                (k) => ({
                  pair: k.symbol,
                  price: parseFloat(k.lastPrice),
                }),
              ),
            )
          }
          return this.handleBybitErrors(
            this.getAllPrices,
            this.endProfilerTime(timeProfile, 'exchange'),
          )(new BybitError(res.retMsg, res.retCode))
        })
        .catch(
          this.handleBybitErrors(
            this.getAllPrices,
            this.endProfilerTime(timeProfile, 'exchange'),
          ),
        )
    )
  }

  /**
   * Convert Bybit order to Common order
   *
   * @param {BybitOrderStatus} order to convert
   * @param {boolean} needFills is needed to query fills
   * @returns {Promise<CommonOrder>} Common order result
   */
  private async convertOrder(order?: AccountOrderV5): Promise<CommonOrder> {
    const orderStatus = (): OrderStatusType => {
      const { orderStatus } = order
      if (['New', 'Created', 'Untriggered'].includes(orderStatus)) {
        return 'NEW'
      }
      if (['PartiallyFilled'].includes(orderStatus)) {
        return 'PARTIALLY_FILLED'
      }
      if (['Filled'].includes(orderStatus)) {
        return 'FILLED'
      }
      if (
        orderStatus === 'PartiallyFilledCanceled' &&
        order.orderType === 'Market' &&
        order.side === 'Buy'
      ) {
        return 'FILLED'
      }
      return 'CANCELED'
    }
    const orderType = (type: OrderTypeV5): OrderTypeT => {
      if (type === 'Limit') {
        return 'LIMIT'
      }
      if (type === 'Market') {
        return 'MARKET'
      }
      return 'MARKET'
    }

    return {
      ...this.orderFee(order),
      symbol: order.symbol,
      orderId: order.orderId,
      clientOrderId: order.orderLinkId,
      transactTime: +order.createdTime,
      updateTime: +order.updatedTime,
      price:
        order.orderType === 'Market'
          ? order.avgPrice
            ? `${+order.avgPrice || +order.price}`
            : order.price
          : order.price,
      origQty: order.qty,
      executedQty: order.cumExecQty,
      cummulativeQuoteQty: this.futures
        ? undefined
        : `${+order.cumExecQty * +order.avgPrice}`,
      status: orderStatus(),
      type: orderType(order.orderType),
      side: order.side === 'Sell' ? 'SELL' : 'BUY',
      fills: [],
      reduceOnly: order.reduceOnly,
      positionSide: this.futures
        ? order.positionIdx === 0
          ? PositionSide.BOTH
          : order.positionIdx === 1
            ? PositionSide.LONG
            : PositionSide.SHORT
        : undefined,
    }
  }

  /**
   * The fee Bybit actually charged for an order.
   *
   * `cumExecFee` is the cumulative fee on the order record — an observation,
   * not our own `qty * rate`. Bybit names the currency in two different ways
   * depending on the account, so both are handled rather than assumed:
   *
   * - `cumFeeDetail` is a currency-keyed map, present on accounts where the
   *   fee can be split (a fee-coin deduction alongside the settle coin). When
   *   Bybit gives us the map it is the authoritative answer and needs no rule
   *   at all, so it wins.
   * - Otherwise the currency follows from the product, which is a venue
   *   invariant rather than a guess. Derivatives fees settle in the settle
   *   coin: quote for linear (USDT/USDC perps), base for inverse. Spot fees
   *   come out of the asset RECEIVED — base on a buy, quote on a sell — which
   *   is why the side is consulted here and not the pair string.
   */
  private orderFee(
    order: AccountOrderV5 & { cumFeeDetail?: Record<string, string> },
  ) {
    const detail = order.cumFeeDetail
    if (detail && typeof detail === 'object') {
      const fromDetail = normalizeOrderFees(
        Object.entries(detail).map(([asset, amount]) => ({ amount, asset })),
        'charge-positive',
      )
      if (fromDetail.feePaid || fromDetail.feeBreakdown) {
        return fromDetail
      }
    }
    const feeSide: 'base' | 'quote' = this.futures
      ? this.coinm
        ? 'base'
        : 'quote'
      : order.side === 'Buy'
        ? 'base'
        : 'quote'
    return normalizeSidedOrderFee(order.cumExecFee, feeSide, 'charge-positive')
  }

  private async convertPosition(position: PositionV5): Promise<PositionInfo> {
    const accountType = await this.getAccountType()
    const old = accountType?.data === 1 || this.coinm
    let isolated = false
    if (!old) {
      const marginMode = await this.getAccountMargin()
      //@ts-ignore
      isolated = marginMode.data === 'ISOLATED_MARGIN'
    }
    isolated =
      isolated || (old ? (position.tradeMode === 0 ? false : true) : false)
    return {
      symbol: position.symbol,
      initialMargin: position.positionIM,
      maintMargin: position.positionMM,
      unrealizedProfit: position.unrealisedPnl,
      positionInitialMargin: position.positionIM,
      openOrderInitialMargin: position.positionIM,
      leverage: position.leverage,
      isolated,
      entryPrice: position.avgPrice,
      maxNotional: '',
      // `side` is an empty string on an empty position; in hedge mode the index
      // names the side either way.
      positionSide:
        position.positionIdx === 1 ||
        (position.positionIdx !== 2 && position.side === 'Buy')
          ? PositionSide.LONG
          : PositionSide.SHORT,
      positionAmt: position.size,
      notional: '',
      isolatedWallet: '',
      updateTime: +position.updatedTime,
      bidNotional: '',
      askNotional: '',
    }
  }

  /**
   * Handle errors from Bybit API<br/>
   *
   * If error code is in {@link BybitExchange#retryErrors} and attempt is less than {@link BybitExchange#retry} - retry action
   */
  /**
   * Read every page of a cursor-paged Bybit v5 list endpoint, one request at a
   * time. Bybit answers one page per request (`/v5/order/realtime` defaults to
   * 20 rows) and hands back `nextPageCursor` for the rest; reading only the
   * first page drops rows silently.
   *
   * A page that answers a non-OK `retMsg` fails the whole read (`ok: false`),
   * so a caller never presents part of the list as complete. A cursor that
   * repeats, or a read still going after `maxPages`, fails it the same way.
   * A rejected request propagates to the caller's `.catch`.
   */
  protected async readAllPages<T>(
    read: (cursor?: string) => Promise<{
      retCode: number
      retMsg: string
      result: { list: T[]; nextPageCursor?: string }
    }>,
    maxPages = 100,
  ): Promise<{ ok: boolean; list: T[]; retMsg: string; retCode: number }> {
    const list: T[] = []
    const seen = new Set<string>()
    let cursor: string | undefined
    for (let page = 0; page < maxPages; page++) {
      const res = await read(cursor)
      if (res.retMsg !== 'OK') {
        return { ok: false, list: [], retMsg: res.retMsg, retCode: res.retCode }
      }
      list.push(...(res.result?.list ?? []))
      const next = res.result?.nextPageCursor
      if (!next) {
        return { ok: true, list, retMsg: res.retMsg, retCode: res.retCode }
      }
      if (seen.has(next)) {
        return {
          ok: false,
          list: [],
          retMsg: `Bybit list pagination repeated cursor after ${list.length} rows`,
          retCode: -1,
        }
      }
      seen.add(next)
      cursor = next
    }
    return {
      ok: false,
      list: [],
      retMsg: `Bybit list pagination did not end after ${maxPages} pages`,
      retCode: -1,
    }
  }

  protected handleBybitErrors<T>(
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
      if (
        this.retryErrors.includes(`${e.code}`) ||
        e.response ||
        e.message
          .toLowerCase()
          .indexOf('Internal System Error'.toLowerCase()) !== -1 ||
        e.message.indexOf('Forbidden') !== -1 ||
        e.message.toLowerCase().indexOf('Server Timeout'.toLowerCase()) !==
          -1 ||
        e.message.toLowerCase().indexOf('Server error'.toLowerCase()) !== -1 ||
        e.message.toLowerCase().indexOf('fetch failed'.toLowerCase()) !== -1 ||
        e.message.toLowerCase().indexOf('getaddrinfo'.toLowerCase()) !== -1 ||
        e.message
          .toLowerCase()
          .indexOf('outside of the recvWindow'.toLowerCase()) !== -1 ||
        e.message.toLowerCase().indexOf('recv_window'.toLowerCase()) !== -1 ||
        e.message.toLowerCase().indexOf('socket hang up'.toLowerCase()) !==
          -1 ||
        e.message.toLowerCase().indexOf('Too many visits'.toLowerCase()) !==
          -1 ||
        e.message.toLowerCase().indexOf('possible ip block'.toLowerCase()) !==
          -1 ||
        e.message.toLowerCase().indexOf('ETIMEDOUT'.toLowerCase()) !== -1 ||
        e.message.toLowerCase().indexOf('ECONNRESET'.toLowerCase()) !== -1 ||
        e.message.toLowerCase().indexOf('EAI_AGAIN'.toLowerCase()) !== -1 ||
        e.message.toLowerCase().indexOf('Gateway Time-out'.toLowerCase()) !==
          -1 ||
        e.message.toLowerCase().indexOf(tls) !== -1 ||
        e.message
          .toLowerCase()
          .indexOf('timeout of 300000ms exceeded'.toLowerCase()) !== -1 ||
        e.message.toLowerCase().indexOf(restApiNotEnabled) !== -1 ||
        e.message.toLowerCase().indexOf(cannotCancel) !== -1
      ) {
        if (timeProfile.attempts < this.retry) {
          if (e.message.toLowerCase().indexOf(restApiNotEnabled) !== -1) {
            Logger.warn(
              `Bybit Rest API trading is not enabled sleep 10s ${timeProfile.attempts}`,
            )
            await sleep(10 * 1000)
          }
          if (e.message.toLowerCase().indexOf('recv_window') !== -1) {
            Logger.warn(`Bybit recv_window sleep 5s ${timeProfile.attempts}`)
            await sleep(5 * 1000)
          }
          if (
            e.message.toLowerCase().indexOf('Too many visits'.toLowerCase()) !==
            -1
          ) {
            const time = 1000
            Logger.log(
              `Bybit Too many visits wait ${time}s ${timeProfile.attempts} ${
                cb.name
              } key#${keyFingerprint(this.key)}`,
            )
            await sleep(time)
          }
          if (
            e.message
              .toLowerCase()
              .indexOf('Gateway Time-out'.toLowerCase()) !== -1
          ) {
            Logger.log(`Bybit Gateway Time-out wait 5s ${timeProfile.attempts}`)
            await sleep(5000)
          }
          if (
            e.message.toLowerCase().indexOf('socket hang up'.toLowerCase()) !==
            -1
          ) {
            const time = 2000 + (timeProfile.attempts - 1) * 1000
            Logger.log(
              `Bybit socket hang up wait ${time}s ${timeProfile.attempts}`,
            )
            await sleep(time)
          }
          if (
            e.message
              .toLowerCase()
              .indexOf('Internal System Error'.toLowerCase()) !== -1
          ) {
            Logger.log(
              `Bybit Internal System Error wait 10s ${timeProfile.attempts}`,
            )
            await sleep(10000)
          }
          if (
            e.message.toLowerCase().indexOf('Server Timeout'.toLowerCase()) !==
            -1
          ) {
            Logger.log(`Bybit Server Timeout wait 10s ${timeProfile.attempts}`)
            await sleep(10000)
          }
          if (
            e.message.toLowerCase().indexOf('Server error'.toLowerCase()) !== -1
          ) {
            Logger.log(`Bybit Server error wait 10s ${timeProfile.attempts}`)
            await sleep(10000)
          }
          if (
            e.message.toLowerCase().indexOf('Server Timeout'.toLowerCase()) !==
            -1
          ) {
            Logger.log(`Forbidden wait 10s ${timeProfile.attempts}`)
            await sleep(10000)
          }
          if (
            e.message
              .toLowerCase()
              .indexOf('possible ip block'.toLowerCase()) !== -1
          ) {
            Logger.log(
              `Bybit Possible ip block wait 10s ${timeProfile.attempts}`,
            )
            await sleep(10000)
          }
          if (
            e.message.toLowerCase().indexOf('ETIMEDOUT'.toLowerCase()) !== -1
          ) {
            Logger.log(`Bybit Timeout wait 10s ${timeProfile.attempts}`)
            await sleep(10000)
          }
          if (
            e.message.toLowerCase().indexOf('ECONNRESET'.toLowerCase()) !== -1
          ) {
            Logger.log(
              `Bybit Connection reset wait 10s ${timeProfile.attempts}`,
            )
            await sleep(10000)
          }
          if (
            e.message.toLowerCase().indexOf('EAI_AGAIN'.toLowerCase()) !== -1
          ) {
            Logger.log(`Bybit EAI_AGAIN wait 10s ${timeProfile.attempts}`)
            await sleep(10000)
          }
          if (
            e.message.toLowerCase().indexOf('getaddrinfo'.toLowerCase()) !== -1
          ) {
            Logger.log(`Bybit getaddrinfo wait 2s ${timeProfile.attempts}`)
            await sleep(2000)
          }
          if (e.message.toLowerCase().indexOf(tls) !== -1) {
            Logger.log(
              `Bybit Timeout wait 10s tls error ${timeProfile.attempts}`,
            )
            await sleep(10000)
          }
          if (e.message.toLowerCase().indexOf(cannotCancel) !== -1) {
            Logger.log(
              `Bybit Cannot cancel order wait 10s ${timeProfile.attempts}`,
            )
            await sleep(10000)
          }
          timeProfile.attempts++
          args.splice(args.length - 1, 1, timeProfile)
          const newResult = await cb.bind(this)(...args)
          return newResult as T
        } else {
          return this.returnBad(timeProfile)(
            new Error(`${this.exchangeProblems}${e.message}`),
          )
        }
      } else {
        const message = e.message
        return this.returnBad(timeProfile)(new Error(message))
      }
    }
  }

  /**
   * Check info from binance provider about limits and set them to {@link BybitExchange#info}
   * If limits exceeded - call {@link BybitExchange} function to wait to reset limits
   */
  protected async checkLimits(
    request:
      | 'cancelOrder'
      | 'openOrder'
      | 'getAllOpenOrders'
      | 'getAllOrders'
      | 'getBalance'
      | 'getOrder'
      | string,
    type: 'post' | 'get' | 'delete',
    timeProfile?: TimeProfile,
  ): Promise<TimeProfile | void> {
    if (timeProfile) {
      timeProfile = this.startProfilerTime(timeProfile, 'queue')
    }

    const limit = limitHelper.addRequest()
    if (limit > 0) {
      Logger.warn(
        `Bybit request must sleep for ${limit / 1000}s. Method: ${request}`,
      )

      await sleep(limit)
      await this.checkLimits(request, type)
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
    timeProfile =
      (await this.checkLimits('getFundingRateHistory', 'get', timeProfile)) ||
      timeProfile
    const category = this.getCategory() as 'linear' | 'inverse'
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .getFundingRateHistory({
        category,
        symbol,
        startTime: from ? +from : undefined,
        endTime: to ? +to : undefined,
        limit: limit ?? 200,
      })
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (res.retMsg !== 'OK') {
          throw new BybitError(res.retMsg, res.retCode)
        }
        return this.returnGood<FundingRateResponse[]>(timeProfile)(
          (res.result?.list ?? []).map((r) => ({
            symbol: r.symbol,
            fundingRate: parseFloat(r.fundingRate),
            fundingTime: +r.fundingRateTimestamp,
          })),
        )
      })
      .catch(
        this.handleBybitErrors(
          this.getFundingRateHistory,
          symbol,
          from,
          to,
          limit,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /**
   * One page of the account's futures executions strictly before `sinceMs`
   * (all of the last 7 days' when omitted), newest first, from
   * `/v5/execution/list`. Only position-moving executions are kept (see
   * `isBybitFill`); the venue's own pages are followed until a
   * page's worth of those is in hand, so a run of funding rows cannot end the
   * history early. An empty page means there is nothing older in the window.
   *
   * `symbol` narrows the read to one contract, so newer fills on others cannot
   * push its fills out of the page (spec 085). Without it, or when the venue
   * refuses it, the whole account is read.
   */
  async getAccountFills(
    sinceMs?: number,
    symbol?: string,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<AccountFill[]>> {
    if (!this.futures) {
      return this.returnGood<AccountFill[]>(timeProfile)([])
    }
    const category = this.getCategory() as 'linear' | 'inverse'
    const linear = category === 'linear'
    const want = 100
    const maxPages = 5
    const fills: AccountFill[] = []
    const seen = new Set<string>()
    let cursor: string | undefined
    try {
      for (let page = 0; page < maxPages && fills.length < want; page++) {
        timeProfile =
          (await this.checkLimits('getAccountFills', 'get', timeProfile)) ||
          timeProfile
        timeProfile = this.startProfilerTime(timeProfile, 'exchange')
        const res = await this.client.getExecutionList({
          category,
          limit: 100,
          ...(symbol ? { symbol } : {}),
          ...(sinceMs ? { endTime: +sinceMs - 1 } : {}),
          ...(cursor ? { cursor } : {}),
        })
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (res.retMsg !== 'OK') {
          throw new BybitError(res.retMsg, res.retCode)
        }
        for (const e of (res.result?.list ?? []) as BybitExecution[]) {
          if (isBybitFill(`${e.execType}`, linear)) {
            fills.push(bybitExecutionToAccountFill(e, linear))
          }
        }
        const next = res.result?.nextPageCursor
        if (!next || seen.has(next)) {
          break
        }
        seen.add(next)
        cursor = next
      }
    } catch (e) {
      if (symbol && refusesSymbol(e.message)) {
        return this.getAccountFills(
          sinceMs,
          undefined,
          this.endProfilerTime(timeProfile, 'exchange'),
        )
      }
      return this.handleBybitErrors<BaseReturn<AccountFill[]>>(
        this.getAccountFills,
        sinceMs,
        symbol,
        this.endProfilerTime(timeProfile, 'exchange'),
      )(e as BybitError & { code: number })
    }
    // `settlements`: a contract's settlement would be among these (spec 076).
    // A reader that finds none can rely on that only when this is set.
    const answer = {
      ...this.returnGood<AccountFill[]>(timeProfile)(
        fills.sort((a, b) => b.timestamp - a.timestamp),
      ),
      settlements: true,
    }
    return answer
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

export default BybitExchange
