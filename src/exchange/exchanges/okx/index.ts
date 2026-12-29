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
  TimeProfile,
  RebateOverview,
  RebateRecord,
  OKXSource,
  KeyPermissions,
} from '../../types'
import {
  parseOkxAccountConfig,
  unknownPermissions,
} from '../../helpers/keyPermissions'
import {
  AccountPosition,
  InstrumentType,
  RestClient as OKXRestClient,
  OrderDetails,
  OrderListItem,
  OrderRequest,
  SetLeverageRequest,
  type APICredentials,
  type RestClientOptions,
} from 'okx-api'
import limitHelper from './limit'
import { MONTH_STEP_MS } from '../../helpers/candleMonth'
import { normalizeOrderFees } from '../../helpers/orderFee'
import {
  readMergedCandles,
  unsupportedInterval,
} from '../../helpers/mergedCandles'
import { Logger } from '@nestjs/common'
import { sleep } from '../../../utils/sleepUtils'
import { RestClient as OKXOrderRestClient } from '../../../okx-custom/rest-client'
import { round } from '../../../utils/math'
import { okxCollateralIsPooled, pooledMarginFromOkx } from './pooledMargin'
import { createHash } from 'crypto'
import { okxFeeRateFor, type OkxFeeRow } from './feeGroup'

class OKXError extends Error {
  code: number

  constructor(message: string, code: number) {
    super(message)
    this.code = code
  }
}

/**
 * OKX's own instrument classification (`instCategory` on every
 * `/api/v5/public/instruments` and `/api/v5/account/instruments` row) mapped to
 * the platform asset class. Present on SPOT, SWAP and FUTURES alike, so one
 * mapper covers every OKX market:
 *   - `1` -> crypto (left undefined so consumers apply their own default and
 *     existing rows stay untouched)
 *   - `3` -> stock. OKX groups equities and equity ETFs under the SAME value and
 *     exposes no sub-signal to separate them, so ETFs (QQQ, SPY) stay `stock`
 *     rather than being guessed from a ticker list.
 *   - `4` -> commodity (metals XAU/XAG and energy CL/BZ; matches how Binance's
 *     `COMMODITY` underlyingType is mapped).
 * Anything unknown returns undefined rather than guessing.
 *
 * `instCategory` is absent from the `okx-api` SDK's typed `Instrument`, hence
 * the `@ts-ignore` at the call site.
 */
export function okxAssetClass(
  instCategory?: string,
): ExchangeInfo['assetClass'] {
  switch (`${instCategory ?? ''}`) {
    case '3':
      return 'stock'
    case '4':
      return 'commodity'
    default:
      return undefined
  }
}

type PositionMode = 'long_short_mode' | 'net_mode'

export const timeIntervalMap = {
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

/**
 * Page size for both candle endpoints. `/market/candles` and
 * `/market/history-candles` each serve up to 300 per call, but OKX defaults to
 * 100 when `limit` is omitted — which is what we used to send, so every chart,
 * backtest and bot warm-up paged at a third of the available rate (bug #243).
 *
 * This is a page size, NOT a candle count: OKX still clamps the response to the
 * requested `before`/`after` window, so a narrower range comes back short
 * rather than reaching past it. That is why the count is constant here instead
 * of the caller's `countData` — feeding a count in would re-create bug #228,
 * where a limit replaced the requested range.
 */
const candleMaxSize = 300

/**
 * OKX's own bar names. 8h is absent because OKX has none; it is merged from 4h
 * (spec 069). From 6h up the plain names open on UTC+8 boundaries, so the UTC
 * variants are asked for.
 */
const okxBars: Partial<Record<ExchangeIntervals, string>> = {
  [ExchangeIntervals.oneM]: '1m',
  [ExchangeIntervals.threeM]: '3m',
  [ExchangeIntervals.fiveM]: '5m',
  [ExchangeIntervals.fifteenM]: '15m',
  [ExchangeIntervals.thirtyM]: '30m',
  [ExchangeIntervals.oneH]: '1H',
  [ExchangeIntervals.twoH]: '2H',
  [ExchangeIntervals.fourH]: '4H',
  [ExchangeIntervals.sixH]: '6Hutc',
  [ExchangeIntervals.twelveH]: '12Hutc',
  [ExchangeIntervals.oneD]: '1Dutc',
  [ExchangeIntervals.threeD]: '3Dutc',
  [ExchangeIntervals.oneW]: '1Wutc',
  [ExchangeIntervals.oneMonth]: '1Mutc',
}

/**
 * Floor between two X-Perp instrument refreshes triggered by a cache MISS
 * (see `ensureXperpMap`). Long enough that a symbol OKX genuinely does not
 * serve costs at most one extra instruments fetch per window, short enough
 * that a newly listed X-Perp resolves on the next call instead of waiting out
 * the 1h map cache.
 */
const XPERP_MISS_RETRY_MS = 5 * 60 * 1000

/** `orders-pending` page size (OKX's maximum) and how many pages a reconcile batch reads. */
const OKX_OPEN_ORDERS_PAGE = 100
const OKX_OPEN_ORDERS_MAX_PAGES = 5

/**
 * Backoff for OKX `50011 Too many requests`.
 *
 * This used to be `(attempts + 1) * 10000` — a **20 second** first retry. Two
 * things were wrong with that.
 *
 * 1. OKX's rate-limit windows on these endpoints are measured in *seconds*, so
 *    waiting 20s to clear a ~2s window overshoots by an order of magnitude.
 * 2. It was longer than the entire budget of the caller that trips it most
 *    often. `addExchange` gives verification 30s end to end (main-app
 *    `core/src/exchange/verify.ts` `VERIFY_TIMEOUT_MS`), and the balancer
 *    `sendtoall`s that probe to EVERY connector instance and awaits them all —
 *    so ONE instance sleeping 20s killed the whole add. Users saw "The exchange
 *    did not respond in time" and could not connect OKX at all.
 *
 * Jitter is the other half of the fix and is NOT decorative. The fan-out legs
 * are issued in the same millisecond and are throttled in the same millisecond;
 * a deterministic ladder made them back off in lockstep and collide again on
 * every round — the same pathology as the Kraken nonce collision (bug #329).
 * Spreading the wake-ups is what actually breaks the cycle.
 *
 * Grows 1s → 2s → 4s → 8s (capped), each randomised over [0.5x, 1.5x], so a
 * typical recovery costs ~1-3s and four retries still fit inside the 30s
 * budget with room for the calls themselves.
 */
/**
 * OKX `51016`: an order under this clOrdId already exists. Matched on the
 * sCode and, as a fallback, on the text OKX has used for it.
 */
const isDuplicateClOrdId = (e: {
  code?: unknown
  msg?: string
  data?: { sCode?: string; sMsg?: string }[]
}) => {
  const first = e?.data?.[0]
  if (`${first?.sCode ?? e?.code}` === '51016') return true
  const text = `${first?.sMsg ?? e?.msg ?? ''}`.toLowerCase()
  return (
    text.includes('duplicated clordid') ||
    text.includes('client order id already exists')
  )
}

/**
 * OKX `51603` ("Order does not exist") on a read-back of an order it has just
 * acknowledged. That is OKX not having indexed the order yet, not a refusal.
 */
const isOrderNotVisibleYet = (e: {
  code?: unknown
  msg?: string
  data?: { sCode?: string; sMsg?: string }[]
}) => {
  const first = e?.data?.[0]
  if (`${first?.sCode ?? e?.code}` === '51603') return true
  return `${first?.sMsg ?? e?.msg ?? ''}`
    .toLowerCase()
    .includes('order does not exist')
}

/** Waits between read-backs of an acknowledged order: ~6.5s in total. */
const acceptedOrderReadBackDelaysMs = [0, 500, 1000, 2000, 3000]

const tooManyRequestsBackoff = (attempts: number) => {
  const base = Math.min(1000 * 2 ** Math.max(0, attempts - 1), 8000)
  return Math.round(base * (0.5 + Math.random()))
}

class OKXExchange extends AbstractExchange implements Exchange {
  /** OKX client */
  protected client: OKXRestClient
  /** OKX order client */
  private orderClient: OKXOrderRestClient
  /** Retry count. Default 10 */
  private retry: number
  /** Array of error codes, after which retry attempt is executed */
  private retryErrors: string[]

  protected futures?: Futures

  private positionMode?: PositionMode

  /**
   * OKX Europe X-Perp (instType=FUTURES, ruleType=xperp) instFamily -> live instId
   * map, e.g. `BTC-USD_UM_XPERP` -> `BTC-USD_UM_XPERP-310404`. Populated from the
   * instruments feed; the expiry suffix rolls rarely so we cache it (1h).
   *
   * Process-wide, not per instance: the service builds a fresh exchange for
   * every request, so an instance map was empty on every order and every
   * order re-downloaded the whole FUTURES instrument list. When that public
   * call failed (a burst of bot orders trips its rate limit) the failure was
   * swallowed, `updateSymbol` handed OKX the bare instFamily and the order was
   * rejected with 51001 ("Instrument ID ... doesn't exist"). The instFamily ->
   * instId mapping is the same on every OKX host, so one copy serves all.
   */
  private static xperpMap = new Map<string, string>()
  private static xperpMapLoaded = 0
  /**
   * Last refresh triggered by a cache MISS, per instFamily (see
   * {@link ensureXperpMap}). Per pair because the map is shared: one pair OKX
   * does not serve must not hold back the refresh another pair needs.
   */
  private static xperpMapMissLoaded = new Map<string, number>()
  /** In-flight instruments refresh, shared so a burst of orders asks once. */
  private static xperpMapLoading?: Promise<void>

  /**
   * In-flight de-duplication for `GET /api/v5/account/config`.
   *
   * Four reads on this client resolve to that ONE endpoint — {@link getUid},
   * {@link getPositionMode}, {@link getKeyPermissions} and
   * {@link getApiPermission} — and key verification fires two of them
   * CONCURRENTLY (`helpers/verify.ts` `withPermissions` races the verifier
   * against the permission probe). OKX rate-limits the endpoint per **UserID**,
   * not per IP, so those duplicates spend a budget that is already scarce: one
   * `addExchange` fans out over every connector instance via `sendtoall`, and
   * each instance was asking twice. Asking once halves the pressure at source.
   *
   * Only the IN-FLIGHT promise is shared, never a settled one. Account config
   * is mutable (position mode, account level) and long-lived bot clients must
   * keep reading it fresh — this collapses concurrent callers and nothing else.
   * A retry driven by {@link handleOkxErrors} therefore always re-requests: by
   * the time it runs the previous promise has settled and cleared itself.
   */
  private accountConfigInFlight?: ReturnType<
    OKXRestClient['getAccountConfiguration']
  >

  private accountConfig() {
    if (!this.accountConfigInFlight) {
      this.accountConfigInFlight = this.client
        .getAccountConfiguration()
        .finally(() => {
          this.accountConfigInFlight = undefined
        })
    }
    return this.accountConfigInFlight
  }

  /**
   * Account mode (`acctLv`) per account, cached briefly.
   *
   * Unlike {@link accountConfig}, which shares only the in-flight promise,
   * this keeps the settled value: it is read on the ORDER path, and
   * `account/config` is rate-limited per **UserID**, so asking once per order
   * would spend a scarce budget on a value that changes only when the user
   * deliberately switches account mode. A short TTL keeps that rare change
   * self-healing without a restart.
   *
   * Keyed by a digest of the credential (never the credential itself) plus
   * the OKX origin, since global and Europe are separate accounts.
   */
  private static acctLvCache = new Map<string, { at: number; acctLv: string }>()
  private static readonly ACCT_LV_TTL = 10 * 60 * 1000

  /**
   * Digest of the credential plus the OKX origin (global and Europe are
   * separate accounts) — identifies the account without holding its key.
   */
  private limitAccountRef(): string {
    return createHash('sha256')
      .update(`${this.key ?? ''}|${this.okxSource ?? ''}`)
      .digest('hex')
      .slice(0, 16)
  }

  private async getAcctLv(): Promise<string | undefined> {
    const cacheKey = this.limitAccountRef()
    const cached = OKXExchange.acctLvCache.get(cacheKey)
    if (cached && +new Date() - cached.at < OKXExchange.ACCT_LV_TTL) {
      return cached.acctLv
    }
    return this.accountConfig()
      .then((account) => {
        const acctLv = account?.[0]?.acctLv
        if (acctLv) {
          OKXExchange.acctLvCache.set(cacheKey, { at: +new Date(), acctLv })
        }
        return acctLv
      })
      .catch(() => undefined)
  }

  /**
   * `tdMode` for a SPOT order.
   *
   * `cash` is valid ONLY in OKX's Spot and Futures account modes. In
   * Multi-currency margin (`acctLv` 3) and Portfolio margin (4) the spot book
   * is part of the unified margin account and every spot order must be
   * `cross`; `cash` is rejected outright with "Parameter tdMode error", so a
   * bot on such an account cannot place a single order (2026-08-31: a new OKX
   * Europe user, 58 orders, 0 fills). An unreadable account config falls back
   * to `cash` — the behaviour that shipped before this existed.
   */
  private async spotTdMode(): Promise<'cash' | 'cross'> {
    const acctLv = await this.getAcctLv()
    return acctLv === '3' || acctLv === '4' ? 'cross' : 'cash'
  }

  constructor(
    futures: Futures,
    key: string,
    secret: string,
    passphrase: string,
    _environment?: string,
    _keysType?: string,
    protected okxSource?: OKXSource,
    private code?: string,
    _subaccount?: boolean,
  ) {
    super({
      key,
      secret,
      passphrase,
      environment: process.env.ENV === 'live' ? 'live' : 'sandbox',
    })
    const options: APICredentials = {
      apiKey: this.key ?? '',
      apiSecret: this.secret ?? '',
      apiPass: this.passphrase ?? '',
    }
    const restOptions: RestClientOptions = {}
    if (this.okxSource === OKXSource.my) {
      restOptions.baseUrl = 'https://eea.okx.com'
    }
    if (this.okxSource === OKXSource.app) {
      restOptions.baseUrl = 'https://us.okx.com'
    }
    this.client = new OKXRestClient(
      this.key ? options : undefined,
      process.env.OKXENV === 'sandbox' ? 'demo' : 'prod',
      restOptions,
    )
    this.orderClient = new OKXOrderRestClient(
      this.key ? options : undefined,
      process.env.OKXENV === 'sandbox' ? 'demo' : 'prod',
      restOptions,
    )
    this.retry = 10
    this.retryErrors = [
      '1',
      '50001',
      '50004',
      '50005',
      '50011',
      '50013',
      '50026',
      '50057',
      '50102',
    ]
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

  async getUid(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<string>> {
    timeProfile =
      (await this.checkLimits(
        'getAccountConfiguration',
        3000,
        3,
        timeProfile,
      )) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return await this.accountConfig()
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (res[0]) {
          return this.returnGood<string>(timeProfile)(res[0].uid)
        } else {
          return this.returnBad(timeProfile)(
            new OKXError('Account not found', 0),
          )
        }
      })
      .catch(
        this.handleOkxErrors(
          this.getUid,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }
  async getAffiliate(
    uid: string,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<boolean>> {
    if (this.okxSource === OKXSource.my || this.okxSource === OKXSource.app) {
      return this.returnGood<boolean>(timeProfile)(false)
    }
    timeProfile =
      (await this.checkLimits('getAffiliate', 3000, 15, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return await this.client
      .getPrivate('/api/v5/affiliate/invitee/detail', { uid })
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.returnGood<boolean>(timeProfile)(!!res?.[0]?.level)
      })
      .catch(
        this.handleOkxErrors(
          this.getAffiliate,
          uid,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  private errorFutures(timeProfile: TimeProfile) {
    return this.returnBad(timeProfile)(new Error('Futures type missed'))
  }

  private async getPositionMode(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<PositionMode>> {
    if (this.positionMode) {
      return this.returnGood<PositionMode>(timeProfile)(this.positionMode)
    }
    timeProfile =
      (await this.checkLimits(
        'getAccountConfiguration',
        3000,
        3,
        timeProfile,
      )) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return await this.accountConfig()
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (res[0]) {
          this.positionMode = res[0].posMode as PositionMode
          return this.returnGood<PositionMode>(timeProfile)(this.positionMode)
        } else {
          return this.returnBad(timeProfile)(
            new OKXError('Account not found', 0),
          )
        }
      })
      .catch(
        this.handleOkxErrors(
          this.getPositionMode,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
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
    // Unlike futures_getPositions/getAllOpenOrders, this method never calls
    // getAllExchangeInfo first, so nothing would have populated xperpMap. On a
    // cold client whose first futures action is setting leverage — which is
    // exactly what a bot does when opening its first deal — updateSymbol would
    // otherwise hand OKX the bare instFamily (BTC-USD_UM_XPERP) instead of the
    // live instId with its expiry suffix, and the call is rejected.
    await this.ensureXperpMap(false, symbol)
    const positionMode = await this.getPositionMode()
    let posMode: PositionMode = 'long_short_mode'
    if (positionMode.status === StatusEnum.ok && positionMode.data) {
      posMode = positionMode.data
    }
    // Isolated leverage in long/short mode belongs to one side, so a caller that
    // names its side leaves the other side and the cross setting alone.
    const only =
      posMode !== 'long_short_mode' || !side || side === PositionSide.BOTH
        ? null
        : side === PositionSide.LONG
          ? 'long'
          : 'short'
    const modes: SetLeverageRequest['mgnMode'][] = only
      ? ['isolated']
      : ['isolated', 'cross']
    const posModes: (SetLeverageRequest['posSide'] | 'none')[] = only
      ? [only]
      : posMode === 'long_short_mode'
        ? ['long', 'short']
        : ['none']
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    for (const m of modes) {
      for (const p of posModes) {
        timeProfile =
          (await this.checkLimits('setLeverage', 3000, 10, timeProfile)) ||
          timeProfile
        const res = await this.client
          .setLeverage({
            instId: this.updateSymbol(symbol),
            lever: `${leverage}`,
            mgnMode: m,
            posSide: p === 'none' || m === 'cross' ? undefined : p,
          })
          .then((result) => {
            if (result) {
              return this.returnGood<number>(timeProfile)(leverage)
            } else {
              timeProfile = this.endProfilerTime(timeProfile, 'exchange')
              return this.returnBad(timeProfile)(
                new OKXError('Cannot set leverage', 0),
              )
            }
          })
          .catch(
            this.handleOkxErrors(
              this.futures_changeLeverage,
              symbol,
              leverage,
              side,
              this.endProfilerTime(timeProfile, 'exchange'),
            ),
          )
        if (res.status === StatusEnum.notok) {
          return res
        }
      }
    }
    timeProfile = this.endProfilerTime(timeProfile, 'exchange')
    return this.returnGood<number>(timeProfile)(leverage)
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
    marginType?: MarginType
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
    const allPairs = await this.getAllExchangeInfo()
    // Without the instrument list every row below would be filtered out and
    // the answer would read as "nothing open".
    if (allPairs.status === StatusEnum.notok) {
      return allPairs
    }
    const pairs = (allPairs.data ?? []).map((p) => p.pair)
    timeProfile =
      (await this.checkLimits('getPositions', 3000, 5, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .getPositions({
        instType: this.isEuPerp ? 'FUTURES' : 'SWAP',
        instId: symbol ? this.updateSymbol(symbol) : undefined,
      })
      .then(async (result) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        const positions: PositionInfo[] = []
        for (const p of result.filter(
          (pos) =>
            pairs.includes(this.clearSymbol(pos.instId)) &&
            (symbol ? this.clearSymbol(pos.instId) === symbol : true),
        )) {
          positions.push(await this.convertPosition(p))
        }
        return this.returnGood<PositionInfo[]>(timeProfile)(positions)
      })
      .catch(
        this.handleOkxErrors(this.futures_getPositions, symbol, timeProfile),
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
    _symbol: string,
    margin: MarginType,
    _leverage: number,
    _count = 1,
  ): Promise<BaseReturn<MarginType>> {
    if (!this.futures) {
      return this.errorFutures(this.getEmptyTimeProfile())
    }
    return this.returnGood<MarginType>(this.getEmptyTimeProfile())(margin)
  }

  async futures_getHedge(_symbol?: string): Promise<BaseReturn<boolean>> {
    if (!this.futures) {
      return this.errorFutures(this.getEmptyTimeProfile())
    }
    return await this.getPositionMode().then((res) => {
      if (res.status === StatusEnum.ok) {
        return this.returnGood<boolean>(res.timeProfile)(
          res.data === 'long_short_mode',
        )
      }
      return res
    })
  }

  async futures_setHedge(
    value: boolean,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<boolean>> {
    if (!this.futures) {
      return this.errorFutures(timeProfile)
    }
    timeProfile =
      (await this.checkLimits('setPositionMode', 3000, 3, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return (
      this.client
        //@ts-ignore
        .setPositionMode(value ? 'long_short_mode' : 'net_mode')
        .then((res) => {
          timeProfile = this.endProfilerTime(timeProfile, 'exchange')
          if (res.length) {
            return this.returnGood<boolean>(timeProfile)(value)
          }
          return this.handleOkxErrors(
            this.futures_setHedge,
            value,
            timeProfile,
          )(new OKXError('Cannot set hedge mode', 0))
        })
        .catch(
          this.handleOkxErrors(
            this.futures_setHedge,
            value,
            this.endProfilerTime(timeProfile, 'exchange'),
          ),
        )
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

  /**
   * GET /api/v5/account/config. `perm` is the key's own permission list
   * ("read_only,trade[,withdraw]") and `ip` its allowlist. Note we read the
   * *declared* permission rather than probing a withdrawal endpoint: OKX's
   * max-withdrawal call returns `code: 0` for keys whose `perm` is only
   * "read_only,trade", so a probe would lie.
   */
  override async getKeyPermissions(): Promise<KeyPermissions> {
    return this.accountConfig()
      .then((account) =>
        account?.length
          ? (parseOkxAccountConfig(account[0]) ??
            unknownPermissions('Unrecognised OKX account config response'))
          : unknownPermissions('OKX account config returned no rows'),
      )
      .catch((e) =>
        unknownPermissions(`OKX account config failed: ${e?.message ?? e}`),
      )
  }

  async getApiPermission(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<boolean>> {
    timeProfile =
      (await this.checkLimits(
        'getAccountConfiguration',
        3000,
        3,
        timeProfile,
      )) || timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.accountConfig()
      .then((account) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (account.length) {
          const readWrite =
            //@ts-ignore
            account[0].perm.includes('trade')
          const permissions = this.futures
            ? ['2', '3', '4'].includes(account[0].acctLv)
            : true
          const result = readWrite && permissions
          if (result) {
            return this.returnGood<boolean>(timeProfile)(true)
          }
          return this.returnBad(timeProfile)(
            new OKXError('Check permissions', 0),
          )
        }
        return this.handleOkxErrors(
          this.getApiPermission,
          timeProfile,
        )(new OKXError('Cannot find user', 0))
      })
      .catch(
        this.handleOkxErrors(
          this.getApiPermission,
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

  /**
   * OKX Europe X-Perps ("Expiry Perps"): EU-regulated, perpetual-style contracts
   * that live under instType=FUTURES (ruleType=xperp), NOT SWAP. They are linear,
   * USD-denominated (EUR/USDC-eligible margin) and their instId carries an expiry
   * suffix (BTC-USD_UM_XPERP-310404). Active only for an OKX Europe futures
   * instance (okxSource=my + a futures market). Everything else keeps the global
   * SWAP rail untouched.
   */
  private get isEuPerp() {
    return this.okxSource === OKXSource.my && !!this.futures
  }

  /**
   * Detects the Gainium X-Perp pair naming convention (`BTC-USD_UM_XPERP`,
   * and the live OKX instId form `BTC-USD_UM_XPERP-310404`) by symbol shape
   * alone, independent of `okxSource`. The public candle/ticker endpoints
   * (used by every terminal chart) build an anonymous, keyless exchange
   * instance with no account context — `okxSource` is never set there — so
   * `isEuPerp` alone can't detect an X-Perp request. Since this suffix is
   * exclusive to EU X-Perp instruments, matching on it is safe: no global
   * SWAP pair is ever named this way.
   */
  private isXperpPair(s: string): boolean {
    return /_UM_XPERP/i.test(s)
  }

  /** OKX instType for this instance's market (EU perps ride the FUTURES rail). */
  private instTypeParam(): InstrumentType {
    return (
      this.futures ? (this.isEuPerp ? 'FUTURES' : 'SWAP') : 'SPOT'
    ) as InstrumentType
  }

  /**
   * Index xperp rows from an instruments response into {@link OKXExchange#xperpMap}
   * (instFamily -> live instId). No-op for rows that aren't live xperp.
   */
  private setXperpMap(
    res:
      | Awaited<ReturnType<OKXRestClient['getInstruments']>>
      | Awaited<ReturnType<OKXRestClient['getAccountInstruments']>>,
  ) {
    for (const s of res) {
      if (s.ruleType === 'xperp' && s.state === 'live') {
        OKXExchange.xperpMap.set(s.instFamily, s.instId)
      }
    }
    if (OKXExchange.xperpMap.size) {
      OKXExchange.xperpMapLoaded = +new Date()
    }
  }

  /**
   * Ensure {@link OKXExchange#xperpMap} is populated before a symbol translation.
   * Cached 1h. No-op for non-EU-perp instances (they use a simple `-SWAP` suffix).
   */
  private async ensureXperpMap(force = false, symbolHint?: string) {
    if (!this.futures) {
      return
    }
    if (!this.isEuPerp && !(symbolHint && this.isXperpPair(symbolHint))) {
      return
    }
    const now = +new Date()
    const fresh = now - OKXExchange.xperpMapLoaded < 60 * 60 * 1000
    // A map that is fresh but does NOT hold the instFamily we are about to
    // translate is worthless for this call: `updateSymbol` falls through to
    // `?? s` and hands OKX the bare instFamily, which it rejects with 51001
    // ("Instrument ID ... doesn't exist"). That is what the hourly funding
    // cron logged for a whole X-Perp symbol at a time, and it repeats every
    // run until the 1h cache happens to expire. Refresh on the miss instead —
    // rate-limited, so an instrument OKX genuinely does not serve cannot turn
    // every call into an instruments fetch.
    const family = symbolHint ? this.clearSymbol(symbolHint) : ''
    const missing = !!family && !OKXExchange.xperpMap.has(family)
    const missRetryable =
      now - (OKXExchange.xperpMapMissLoaded.get(family) ?? 0) >=
      XPERP_MISS_RETRY_MS
    const usable = OKXExchange.xperpMap.size > 0 && fresh && !force
    if (usable && !(missing && missRetryable)) {
      return
    }
    if (usable && missing) {
      OKXExchange.xperpMapMissLoaded.set(family, now)
    }
    if (!OKXExchange.xperpMapLoading) {
      OKXExchange.xperpMapLoading = this.client
        .getInstruments({ instType: 'FUTURES' })
        .then((res) => this.setXperpMap(res))
        .catch((e: Error & { msg?: string; code?: string }) => {
          Logger.warn(
            `OKX X-Perp instrument refresh failed: ${e?.message ?? e?.msg ?? e} (${e?.code ?? ''})`,
          )
        })
        .finally(() => {
          OKXExchange.xperpMapLoading = undefined
        })
    }
    await OKXExchange.xperpMapLoading
  }

  private getCategory() {
    return this.futures ? (this.usdm ? 'linear' : 'inverse') : null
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
      (await this.checkLimits('cancelOrder', 3000, 25, timeProfile)) ||
      timeProfile
    await this.ensureXperpMap(false, order.symbol)
    const { newClientOrderId, symbol: _symbol } = order
    const symbol = this.updateSymbol(_symbol)
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .cancelOrder({
        clOrdId: newClientOrderId,
        instId: symbol,
      })
      .then(async (res) => {
        if (res.length && res[0].sCode === '0') {
          timeProfile = this.endProfilerTime(timeProfile, 'exchange')
          timeProfile =
            (await this.checkLimits(
              'getOrderDetails',
              3000,
              25,
              timeProfile,
            )) || timeProfile
          timeProfile = this.startProfilerTime(timeProfile, 'exchange')
          const order = await this.client.getOrderDetails({
            clOrdId: res[0].clOrdId,
            instId: symbol,
          })
          timeProfile = this.endProfilerTime(timeProfile, 'exchange')
          if (order.length === 0) {
            return this.returnBad(timeProfile)(
              new OKXError('Order not found', 0),
            )
          }
          return this.returnGood<CommonOrder>(timeProfile)(
            await this.convertOrder(order[0]),
          )
        }
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.handleOkxErrors(
          this.cancelOrder,
          order,
          timeProfile,
        )(
          new OKXError(
            res?.[0]?.sMsg ?? 'Cannot cancel order',
            +(res?.[0]?.sCode ?? '0'),
          ),
        )
      })
      .catch(
        this.handleOkxErrors(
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
      (await this.checkLimits('cancelOrder', 3000, 25, timeProfile)) ||
      timeProfile
    await this.ensureXperpMap(false, order.symbol)
    const { orderId } = order
    // The pair name is not the instrument id of a swap (`-SWAP`).
    const symbol = this.updateSymbol(order.symbol)
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .cancelOrder({
        ordId: orderId,
        instId: symbol,
      })
      .then(async (res) => {
        if (res.length && res[0].sCode === '0') {
          timeProfile = this.endProfilerTime(timeProfile, 'exchange')
          timeProfile =
            (await this.checkLimits(
              'getOrderDetails',
              3000,
              25,
              timeProfile,
            )) || timeProfile
          timeProfile = this.startProfilerTime(timeProfile, 'exchange')
          const order = await this.client.getOrderDetails({
            // An order placed on OKX itself has no client id.
            ordId: orderId,
            instId: symbol,
          })
          timeProfile = this.endProfilerTime(timeProfile, 'exchange')
          if (order.length === 0) {
            return this.returnBad(timeProfile)(
              new OKXError('Order not found', 0),
            )
          }
          return this.returnGood<CommonOrder>(timeProfile)(
            await this.convertOrder(order[0]),
          )
        }
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.handleOkxErrors(
          this.cancelOrderByOrderIdAndSymbol,
          order,
          timeProfile,
        )(
          new OKXError(
            res?.[0]?.sMsg ?? 'Cannot cancel order',
            +(res?.[0]?.sCode ?? '0'),
          ),
        )
      })
      .catch(
        this.handleOkxErrors(
          this.cancelOrderByOrderIdAndSymbol,
          order,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /** Get exchange info for all pairs
   * @return {Promise<BaseReturn<(ExchangeInfo & {pair: string})[]>>} Exchange info about all pair
   */
  async getAllExchangeInfo(timeProfile = this.getEmptyTimeProfile()): Promise<
    BaseReturn<
      (ExchangeInfo & {
        pair: string
        maxLeverage?: string
        stepLeverage?: string
        minLeverage?: string
      })[]
    >
  > {
    timeProfile =
      (await this.checkLimits('getInstruments', 3000, 10, timeProfile)) ||
      timeProfile
    const category = this.getCategory()
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .getInstruments({ instType: this.instTypeParam() })
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (res?.length) {
          this.setXperpMap(res)
          this.setFeeGroups(res)
          return this.returnGood<
            (ExchangeInfo & { pair: string; maxLeverage?: string })[]
          >(timeProfile)(this.mapInstrumentsToInfo(res, category))
        }
        return this.returnBad(timeProfile)(new OKXError('No data', 0))
      })
      .catch(
        this.handleOkxErrors(
          this.getAllExchangeInfo,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /**
   * Shared mapper: OKX instrument rows → Gainium ExchangeInfo. Used by both the
   * public `getAllExchangeInfo` and the authenticated, account-scoped
   * `getAccountSpotExchangeInfo` (OKX Europe) so both produce identical shapes.
   */
  private mapInstrumentsToInfo(
    res:
      | Awaited<ReturnType<OKXRestClient['getInstruments']>>
      | Awaited<ReturnType<OKXRestClient['getAccountInstruments']>>,
    category: 'linear' | 'inverse' | null,
  ) {
    return res
      .filter(
        (d) =>
          d.state === 'live' &&
          (category ? d.ctType === category : true) &&
          // EU perps ride instType=FUTURES, which also carries normal calendar
          // futures — keep only the xperp rows for an OKX Europe futures account.
          (this.isEuPerp ? d.ruleType === 'xperp' : true),
      )
      .map((s) => {
        let minAmount = this.futures
          ? category === 'linear'
            ? round(+s.ctVal * +s.minSz, 10)
            : 0.0001
          : +s.minSz
        minAmount = isNaN(minAmount)
          ? this.futures
            ? category === 'linear'
              ? +s.ctVal
              : 0.0001
            : +s.minSz
          : minAmount
        const step = this.futures ? minAmount : +s.lotSz
        return {
          pair: this.futures ? s.instFamily : s.instId,
          // OKX classifies every instrument itself; no name heuristics needed.
          //@ts-ignore -- instCategory is not on the SDK's typed Instrument
          assetClass: okxAssetClass(s.instCategory),
          baseAsset: {
            minAmount,
            maxAmount: +s.maxLmtSz,
            step,
            name: this.futures
              ? category === 'linear'
                ? s.ctValCcy
                : //@ts-ignore
                  s.settleCcy
              : s.baseCcy,
            maxMarketAmount: +s.maxMktSz || +s.maxLmtSz,
            multiplier: this.usdm ? +s.ctVal : undefined,
          },
          quoteAsset: {
            minAmount: this.futures
              ? category === 'linear'
                ? +s.lotSz
                : +s.ctVal
              : +s.lotSz,
            name: this.futures
              ? category === 'linear'
                ? // OKX Europe X-Perps report settleCcy as the unified-margin
                  // pool label "USD" (quoteCcy is empty) — an asset no EU
                  // account actually holds, so a USD-quoted pair can never
                  // pass the engine's balance check and a deal never starts.
                  // EU accounts fund and settle these in USDC; quote them as
                  // such so balances, order sizing and the bot form line up.
                  s.ruleType === 'xperp'
                  ? 'USDC'
                  : //@ts-ignore
                    s.settleCcy
                : s.ctValCcy
              : s.quoteCcy,
          },
          maxOrders: 500,
          priceAssetPrecision: this.getPricePrecision(s.tickSz),
          maxLeverage: s.lever,
        }
      })
  }

  /**
   * Authoritative SPOT instrument universe for an OKX Europe account
   * (`okxSource=my` → eea.okx.com). Unlike `getAllExchangeInfo` (public feed,
   * which advertises the global USDT set EU accounts cannot trade), this hits
   * the authenticated, account-scoped `/api/v5/account/instruments` and returns
   * only what the account may actually trade — USDC/EUR spot. Must be called on
   * a spot instance (Futures.null) with API keys set. Phase 1 = spot only;
   * X-Perps (instType FUTURES) are handled separately.
   */
  async getAccountSpotExchangeInfo(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<
    BaseReturn<(ExchangeInfo & { pair: string; maxLeverage?: string })[]>
  > {
    timeProfile =
      (await this.checkLimits('getInstruments', 3000, 10, timeProfile)) ||
      timeProfile
    const category = this.getCategory()
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .getAccountInstruments({ instType: 'SPOT' })
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (res?.length) {
          return this.returnGood<
            (ExchangeInfo & { pair: string; maxLeverage?: string })[]
          >(timeProfile)(this.mapInstrumentsToInfo(res, category))
        }
        return this.returnBad(timeProfile)(new OKXError('No data', 0))
      })
      .catch(
        this.handleOkxErrors(
          this.getAccountSpotExchangeInfo,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /**
   * Authoritative FUTURES (X-Perp) instrument universe for an OKX Europe account
   * (`okxSource=my` → eea.okx.com). Mirrors {@link getAccountSpotExchangeInfo} but
   * hits the account-scoped `/api/v5/account/instruments?instType=FUTURES` and keeps
   * only `ruleType=xperp` rows (the EU X-Perps). Must be called on a futures
   * instance (okxLinear → Futures.usdm) with API keys set.
   */
  async getAccountFuturesExchangeInfo(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<
    BaseReturn<(ExchangeInfo & { pair: string; maxLeverage?: string })[]>
  > {
    timeProfile =
      (await this.checkLimits('getInstruments', 3000, 10, timeProfile)) ||
      timeProfile
    const category = this.getCategory()
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .getAccountInstruments({ instType: 'FUTURES' })
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (res?.length) {
          this.setXperpMap(res)
          this.setFeeGroups(res)
          return this.returnGood<
            (ExchangeInfo & { pair: string; maxLeverage?: string })[]
          >(timeProfile)(this.mapInstrumentsToInfo(res, category))
        }
        return this.returnBad(timeProfile)(new OKXError('No data', 0))
      })
      .catch(
        this.handleOkxErrors(
          this.getAccountFuturesExchangeInfo,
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
    const allPairs = await this.getAllExchangeInfo()
    // Without the instrument list every row below would be filtered out and
    // the answer would read as "nothing open".
    if (allPairs.status === StatusEnum.notok) {
      return allPairs
    }
    const pairs = (allPairs.data ?? []).map((p) => p.pair)
    timeProfile =
      (await this.checkLimits('getOrderList', 3000, 25, timeProfile)) ||
      timeProfile
    const input: { instId?: string; instType: InstrumentType } = {
      instId: this.updateSymbol(symbol),
      instType: this.instTypeParam(),
    }
    if (!symbol) {
      delete input.instId
    }
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .getOrderList(input)
      .then(async (orders) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (returnOrders) {
          const convertedOrders: CommonOrder[] = []
          for (const o of orders.filter(
            (o) =>
              pairs.includes(this.clearSymbol(o.instId)) &&
              (symbol ? this.clearSymbol(o.instId) === symbol : true),
          )) {
            const data = await this.convertOrder(o)
            convertedOrders.push(data)
          }
          return this.returnGood<CommonOrder[]>(timeProfile)(convertedOrders)
        }
        return this.returnGood<number>(timeProfile)(orders.length)
      })
      .catch(
        this.handleOkxErrors<BaseReturn<CommonOrder[] | number>>(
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
    let feeRow: OkxFeeRow | undefined
    const pairs = await this.getAllExchangeInfo()
    timeProfile =
      (await this.checkLimits('getFeeRates', 3000, 3, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    await this.client
      .getFeeRates({ instType: this.instTypeParam() })
      .then(async (fees) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (fees.length) {
          feeRow = fees[0] as OkxFeeRow
          return
        }
        return this.handleOkxErrors(
          this.getAllUserFees,
          timeProfile,
        )(new OKXError('Cannot get fees', 0))
      })
      .catch(
        this.handleOkxErrors(
          this.getAllUserFees,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
    timeProfile = this.endProfilerTime(timeProfile, 'exchange')
    return this.returnGood<(UserFee & { pair: string })[]>(timeProfile)(
      (pairs.data ?? []).map((p) => ({
        pair: p.pair,
        // Each pair at its own fee group's rate (spec 055).
        ...okxFeeRateFor(feeRow, this.feeGroupByPair.get(p.pair)),
      })),
    )
  }

  /** pair -> OKX instrument fee `groupId`, from the last instruments read. */
  private feeGroupByPair = new Map<string, string>()

  private setFeeGroups(
    res:
      | Awaited<ReturnType<OKXRestClient['getInstruments']>>
      | Awaited<ReturnType<OKXRestClient['getAccountInstruments']>>,
  ) {
    const groups = new Map<string, string>()
    for (const s of res) {
      //@ts-ignore -- groupId is not on the SDK's typed Instrument
      const groupId = s.groupId
      const pair = this.futures ? s.instFamily : s.instId
      if (pair && groupId !== undefined && `${groupId}` !== '') {
        groups.set(pair, `${groupId}`)
      }
    }
    this.feeGroupByPair = groups
  }

  /** Bybit get balance
   * get user account info from bybit and look for necessary balances
   *
   * @returns {Promise<BaseReturn<FreeAsset>>}
   */
  async getBalance(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<FreeAsset>> {
    timeProfile =
      (await this.checkLimits('getBalance', 3000, 5, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .getBalance()
      .then((balances) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (balances.length) {
          return this.returnGood<FreeAsset>(timeProfile)(
            balances[0].details.map((b) => ({
              asset: b.ccy,
              free: +b.availBal,
              locked: +b.frozenBal,
            })),
          )
        }
        return this.handleOkxErrors(
          this.getBalance,
          timeProfile,
        )(new OKXError('Balances not found', 0))
      })
      .catch(
        this.handleOkxErrors(
          this.getBalance,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  /**
   * Pooled collateral in USD for a futures connection on a Multi-currency or
   * Portfolio margin account (see {@link pooledMarginFromOkx}); `null` for
   * spot, for the other account modes, and when the mode can't be read.
   *
   * Two reads (account mode, cached; then the balance). Callers ask only
   * after their own per-coin check has come up short.
   */
  async getMarginAvailableUsd(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<number | null>> {
    if (!this.futures || !okxCollateralIsPooled(await this.getAcctLv())) {
      return this.returnGood<number | null>(timeProfile)(null)
    }
    timeProfile =
      (await this.checkLimits('getBalance', 3000, 5, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .getBalance()
      .then(async (balances) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.returnGood<number | null>(timeProfile)(
          pooledMarginFromOkx(await this.getAcctLv(), balances?.[0]),
        )
      })
      .catch(
        this.handleOkxErrors(
          this.getMarginAvailableUsd,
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

  /**
   * Resolve a reconcile pass's orders from the account's OPEN orders on the
   * pair, a page of up to 100 per call, instead of one order-details call per
   * order.
   *
   * OKX has no multi-id order lookup, so the reconcile pass asked for every
   * open order of a bot one by one — one call per resting order, per pass.
   *
   * An order still on the open list is answered exactly as `getOrder` would
   * (same row shape, same conversion). An order that is NOT on it has filled
   * or been cancelled since, and is left out of the result: the caller then
   * resolves it with its per-order lookup, which is the read that finds out
   * which. So only the orders that changed cost a call of their own. The
   * answer is good even when nothing matched — "none of these are open" is
   * the venue's answer, not a failure to ask.
   */
  override async getOrdersBatch({
    symbol,
    newClientOrderIds,
  }: {
    symbol: string
    newClientOrderIds: string[]
  }): Promise<BaseReturn<CommonOrder[]>> {
    let timeProfile = this.getEmptyTimeProfile()
    const wanted = new Set(newClientOrderIds)
    if (!symbol || !wanted.size) {
      return super.getOrdersBatch({ symbol, newClientOrderIds })
    }
    await this.ensureXperpMap(false, symbol)
    const instId = this.updateSymbol(symbol)
    const orders: CommonOrder[] = []
    let after: string | undefined
    for (let page = 0; page < OKX_OPEN_ORDERS_MAX_PAGES; page++) {
      timeProfile =
        (await this.checkLimits('getOrderList', 3000, 25, timeProfile)) ||
        timeProfile
      timeProfile = this.startProfilerTime(timeProfile, 'exchange')
      let rows: OrderListItem[]
      try {
        rows = await this.client.getOrderList({
          instType: this.instTypeParam(),
          instId,
          limit: `${OKX_OPEN_ORDERS_PAGE}`,
          ...(after ? { after } : {}),
        })
      } catch {
        // Nothing read: decline, and the caller resolves every order itself.
        // A later page failing still leaves the rows already found valid —
        // an order absent from the answer is resolved per order, never
        // taken as gone.
        if (page === 0) {
          return super.getOrdersBatch({ symbol, newClientOrderIds })
        }
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        break
      }
      timeProfile = this.endProfilerTime(timeProfile, 'exchange')
      for (const o of rows ?? []) {
        if (wanted.has(o.clOrdId)) {
          orders.push(await this.convertOrder(o))
        }
      }
      if (!rows?.length || rows.length < OKX_OPEN_ORDERS_PAGE) {
        break
      }
      if (orders.length === wanted.size) {
        break
      }
      after = rows[rows.length - 1].ordId
    }
    return this.returnGood<CommonOrder[]>(timeProfile)(orders)
  }

  async getOrder(
    data: {
      symbol: string
      newClientOrderId: string
    },
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<CommonOrder>> {
    timeProfile =
      (await this.checkLimits('getOrderDetails', 3000, 25, timeProfile)) ||
      timeProfile

    await this.ensureXperpMap(false, data.symbol)
    const { newClientOrderId, symbol: _symbol } = data
    const symbol = this.updateSymbol(_symbol)
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .getOrderDetails({ instId: symbol, clOrdId: newClientOrderId })
      .then(async (res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (res.length) {
          return this.returnGood<CommonOrder>(timeProfile)(
            await this.convertOrder(res[0]),
          )
        }
        return this.handleOkxErrors(
          this.getOrder,
          data,
          timeProfile,
        )(new OKXError('Cannot find order', 0))
      })
      .catch(
        this.handleOkxErrors(
          this.getOrder,
          data,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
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
        maker: 0.0008,
        taker: 0.001,
      },
    )
  }

  /** Get the latest price for a given pair
   * @param {string} symbol symbol to look for
   * @param count
   * @returns {Promise<BaseReturn<number>>} latest price
   */
  async latestPrice(symbol: string): Promise<BaseReturn<number>> {
    return await this.getAllPrices().then((res) => {
      if (res.status === StatusEnum.ok) {
        return this.returnGood<number>(res.timeProfile)(
          res.data.find((p) => p.pair === symbol)?.price,
        )
      }
      return res
    })
  }

  /** Best bid / best ask for a pair from the instrument's ticker */
  async bookTicker(
    symbol: string,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<BookTicker>> {
    timeProfile =
      (await this.checkLimits('getTicker', 2000, 20, timeProfile)) ||
      timeProfile
    // An X-Perp pair is an instFamily; translate it to the live instId.
    await this.ensureXperpMap(false, symbol)
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .getTicker({ instId: this.updateSymbol(symbol) })
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        const book = toBookTicker(res?.[0]?.bidPx, res?.[0]?.askPx)
        if (!book) {
          return this.returnBad(timeProfile)(noBookTicker(symbol))
        }
        return this.returnGood<BookTicker>(timeProfile)(book)
      })
      .catch(
        this.handleOkxErrors(
          this.bookTicker,
          symbol,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  private updateSymbol(s: string) {
    if (this.isEuPerp || this.isXperpPair(s)) {
      // gainium pair == instFamily (BTC-USD_UM_XPERP) -> live instId with expiry
      return OKXExchange.xperpMap.get(s) ?? s
    }
    return `${s}${this.futures ? '-SWAP' : ''}`
  }

  private clearSymbol(s: string) {
    if (this.isEuPerp || this.isXperpPair(s)) {
      // BTC-USD_UM_XPERP-310404 -> BTC-USD_UM_XPERP
      return s.replace(/-\d{6,}$/, '')
    }
    return s.replace(/-SWAP$/, '')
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
      marginType?: MarginType
    },
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<CommonOrder>> {
    timeProfile =
      (await this.checkLimits('openOrder', 3000, 25, timeProfile)) ||
      timeProfile
    const {
      symbol: _symbol,
      side,
      quantity,
      price,
      newClientOrderId,
      type,
      reduceOnly,
      positionSide,
      marginType,
    } = order
    await this.ensureXperpMap(false, _symbol)
    const symbol = this.updateSymbol(_symbol)
    const spotTdMode = this.futures ? undefined : await this.spotTdMode()
    const request: OrderRequest = {
      instId: symbol,
      side: side === 'BUY' ? 'buy' : 'sell',
      sz: `${quantity}`,
      clOrdId: newClientOrderId || '',
      ordType: type === 'MARKET' ? 'market' : 'limit',
      tdMode: this.futures
        ? marginType === MarginType.CROSSED
          ? 'cross'
          : 'isolated'
        : (spotTdMode ?? 'cash'),
      tgtCcy: 'base_ccy',
      tag: this.code,
    }
    if (this.futures && typeof reduceOnly !== 'undefined') {
      request.reduceOnly = reduceOnly
    }
    if (this.futures) {
      delete request.tgtCcy
    }
    if (this.futures) {
      request.posSide = positionSide
        ? positionSide === PositionSide.LONG
          ? 'long'
          : positionSide === PositionSide.SHORT
            ? 'short'
            : 'net'
        : 'net'
    }
    if (type === 'LIMIT') {
      request.px = this.convertNumberToString(price)
    }
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    // The submit and the read-back are separate on purpose. Once OKX has
    // accepted the order, submitting it again under the same clOrdId can only
    // earn a 51016 ("already exists"), which the caller reads as a refusal and
    // writes off an order that is live on the venue. So a failed read-back
    // retries the READ (`getOrder`), and a failed submit asks OKX before it
    // re-submits (`resubmitOrder`).
    let submitAck: { ordId?: string; ts?: string } | undefined
    const submitError = await this.orderClient.submitOrder(request).then(
      (res: unknown) => {
        submitAck = (Array.isArray(res) ? res[0] : undefined) as
          { ordId?: string; ts?: string } | undefined
        return undefined
      },
      (e) => e ?? new Error('OKX submit failed'),
    )
    if (submitError) {
      timeProfile = this.endProfilerTime(timeProfile, 'exchange')
      if (newClientOrderId && isDuplicateClOrdId(submitError)) {
        const existing = await this.findOrderByClientId(
          symbol,
          newClientOrderId,
          timeProfile,
        )
        if (existing) {
          Logger.warn(
            `OKX ${newClientOrderId} already exists on ${symbol}, returning the existing order`,
          )
          return existing
        }
      }
      return this.handleOkxErrors(
        this.resubmitOrder,
        order,
        timeProfile,
      )(submitError)
    }
    try {
      timeProfile =
        (await this.checkLimits('getOrderDetails', 3000, 25, timeProfile)) ||
        timeProfile
      const search = {
        clOrdId: order.newClientOrderId,
        instId: symbol,
      }
      // OKX acknowledged the order, but can take seconds to serve it from the
      // order-details endpoint, answering an empty list or `51603` "Order does
      // not exist" meanwhile. Passing that answer on told the bot the order
      // was refused while it rested live on the venue, untracked, holding the
      // funds the bot's next attempt then lacked. So keep asking for a while.
      let orderData: OrderDetails[] = []
      for (const [i, delay] of acceptedOrderReadBackDelaysMs.entries()) {
        if (delay) {
          Logger.warn(
            `OKX order ${order.newClientOrderId} not readable yet. Sleep ${delay}ms`,
          )
          await sleep(delay)
        }
        if (i) {
          timeProfile =
            (await this.checkLimits(
              'getOrderDetails',
              3000,
              25,
              timeProfile,
            )) || timeProfile
        }
        try {
          orderData = await this.client.getOrderDetails(search)
        } catch (e) {
          if (!isOrderNotVisibleYet(e as any)) throw e
          orderData = []
        }
        if (orderData.length) break
      }
      timeProfile = this.endProfilerTime(timeProfile, 'exchange')
      if (orderData.length) {
        return this.returnGood<CommonOrder>(timeProfile)(
          await this.convertOrder(orderData[0]),
        )
      }
      // Still not readable, but OKX's own submit answer carried an `ordId`:
      // the order exists. Report it as resting; its fills arrive on the
      // user stream. A market order has no price to report, so it is left
      // to the bot's ambiguous-outcome check instead.
      if (submitAck?.ordId && type === 'LIMIT') {
        Logger.warn(
          `OKX order ${order.newClientOrderId} acknowledged as ${submitAck.ordId} but not readable after ${acceptedOrderReadBackDelaysMs.length} attempts. Returning it as NEW`,
        )
        const ts = submitAck.ts || `${Date.now()}`
        return this.returnGood<CommonOrder>(timeProfile)(
          await this.convertOrder({
            instId: symbol,
            ordId: submitAck.ordId,
            clOrdId: newClientOrderId,
            px: request.px,
            sz: request.sz,
            side: request.side,
            ordType: request.ordType,
            posSide: request.posSide,
            reduceOnly: request.reduceOnly,
            state: 'live',
            accFillSz: '0',
            cTime: ts,
            uTime: ts,
          } as unknown as OrderDetails),
        )
      }
      if (submitAck?.ordId) {
        return this.returnBad(timeProfile)(
          new Error(
            `OKX order ${order.newClientOrderId} acknowledged as ${submitAck.ordId}, read-back timeout`,
          ),
        )
      }

      return this.handleOkxErrors(
        this.getOrder,
        { symbol, newClientOrderId },
        timeProfile,
      )(new OKXError('Cannot find order', 0))
    } catch (e) {
      // The order is on OKX; only reading it back failed. `getOrder` maps the
      // pair itself, so it gets the Gainium pair, not the instId.
      return this.handleOkxErrors(
        this.getOrder,
        { symbol: _symbol, newClientOrderId },
        this.endProfilerTime(timeProfile, 'exchange'),
      )(e as any)
    }
  }

  /**
   * The retry target for a failed submit. The failure may have been a lost
   * response to an order OKX did accept, so ask first and only re-submit when
   * OKX does not have it.
   */
  private async resubmitOrder(
    order: Parameters<OKXExchange['openOrder']>[0],
    timeProfile: TimeProfile,
  ): Promise<BaseReturn<CommonOrder>> {
    if (order.newClientOrderId) {
      const existing = await this.findOrderByClientId(
        this.updateSymbol(order.symbol),
        order.newClientOrderId,
        timeProfile,
      )
      if (existing) {
        Logger.warn(
          `OKX ${order.newClientOrderId} reached ${order.symbol} despite the failed submit, not re-submitting`,
        )
        return existing
      }
    }
    return this.openOrder(order, timeProfile)
  }

  /**
   * One read of an order by clOrdId. `undefined` when OKX does not have it OR
   * the read itself failed; the callers then fall back to what they would have
   * done without asking, so this never throws.
   */
  private async findOrderByClientId(
    instId: string,
    clOrdId: string,
    timeProfile: TimeProfile,
  ): Promise<BaseReturn<CommonOrder> | undefined> {
    try {
      timeProfile =
        (await this.checkLimits('getOrderDetails', 3000, 25, timeProfile)) ||
        timeProfile
      const found = await this.client.getOrderDetails({ instId, clOrdId })
      if (found.length) {
        return this.returnGood<CommonOrder>(timeProfile)(
          await this.convertOrder(found[0]),
        )
      }
    } catch {
      // unknown — the caller decides without the answer
    }
    return undefined
  }

  async getNewCandles(
    symbol: string,
    interval: ExchangeIntervals,
    from?: number,
    to?: number,
    countData?: number,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<CandleResponse[]>> {
    await this.ensureXperpMap(false, symbol)
    timeProfile =
      (await this.checkLimits('getCandles', 3000, 30, timeProfile)) ||
      timeProfile
    if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
      const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
      if (diff >= this.timeout * 2) {
        Logger.error(
          `OKX Queue time is too long ${diff / 1000} getNewCandles ${
            this.futures ? 'spot' : this.usdm ? 'linear' : 'inverse'
          }`,
        )
        return this.returnBad(timeProfile)(new Error('Response timeout'))
      }
    }
    const data = {
      before: `${from}`,
      after: `${to}`,
    }
    if (typeof from === 'undefined') {
      delete data.before
    }
    if (typeof to === 'undefined') {
      delete data.after
    }
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .getCandles({
        instId: this.updateSymbol(symbol),
        bar: okxBars[interval],
        before: data.before,
        after: data.after,
        limit: `${candleMaxSize}`,
      })
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.returnGood<CandleResponse[]>(timeProfile)(
          res.map((k) => ({
            open: k[1],
            close: k[4],
            high: k[2],
            low: k[3],
            time: +k[0],
            volume: k[5],
          })),
        )
      })
      .catch(
        this.handleOkxErrors(
          this.getNewCandles,
          symbol,
          interval,
          from,
          to,
          countData,
          this.endProfilerTime(timeProfile, 'exchange'),
        ),
      )
  }

  async getCandles(
    symbol: string,
    interval: ExchangeIntervals,
    from?: number,
    to?: number,
    countData?: number,
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<CandleResponse[]>> {
    const unsupported = unsupportedInterval('OKX', interval, timeIntervalMap)
    if (unsupported) {
      return this.returnBad(timeProfile)(unsupported)
    }
    if (interval === ExchangeIntervals.eightH) {
      return readMergedCandles({
        from,
        to,
        maxBars: candleMaxSize,
        step: timeIntervalMap[interval],
        baseStep: timeIntervalMap[ExchangeIntervals.fourH],
        pageSize: candleMaxSize,
        timeProfile,
        // Both of OKX's bounds are exclusive.
        read: (start, end, profile) =>
          this.getCandles(
            symbol,
            ExchangeIntervals.fourH,
            start - 1,
            end + 1,
            undefined,
            profile,
          ),
        done: (candles, profile) =>
          this.returnGood<CandleResponse[]>(profile)(candles),
      })
    }
    const date = +new Date()
    if (from && date - from < timeIntervalMap[interval] * 1400) {
      return this.getNewCandles(
        symbol,
        interval,
        from,
        to,
        countData,
        timeProfile,
      )
    }
    await this.ensureXperpMap(false, symbol)
    timeProfile =
      (await this.checkLimits('getHistoricCandles', 3000, 10, timeProfile)) ||
      timeProfile
    if (timeProfile.inQueueStartTime && timeProfile.inQueueEndTime) {
      const diff = timeProfile.inQueueEndTime - timeProfile.inQueueStartTime
      if (diff >= this.timeout * 2) {
        Logger.error(
          `OKX Queue time is too long ${diff / 1000} getCandles ${
            this.futures ? 'spot' : this.usdm ? 'linear' : 'inverse'
          }`,
        )
        return this.returnBad(timeProfile)(new Error('Response timeout'))
      }
    }
    const data = {
      before: `${from}`,
      after: `${to}`,
    }
    if (typeof from === 'undefined') {
      delete data.before
    }
    if (typeof to === 'undefined') {
      delete data.after
    }
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .getHistoricCandles({
        instId: this.updateSymbol(symbol),
        bar: okxBars[interval],
        before: data.before,
        after: data.after,
        limit: `${candleMaxSize}`,
      })
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.returnGood<CandleResponse[]>(timeProfile)(
          res.map((k) => ({
            open: k[1],
            close: k[4],
            high: k[2],
            low: k[3],
            time: +k[0],
            volume: k[5],
          })),
        )
      })
      .catch(
        this.handleOkxErrors(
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
  /**
   * OKX Europe X-Perp tickers (instType=FUTURES, ruleType=xperp), cached.
   *
   * The aggregate price list is built by an ANONYMOUS client (no account, so no
   * `okxSource`), which makes `isEuPerp` false and `instTypeParam()` resolve to
   * SWAP — so X-Perps were simply absent from `/prices` and anything matching a
   * live price by pair found nothing for them (bot-form TP/DCA order preview lines,
   * quote-currency conversion). The candle path solves the same problem via
   * symbol-shape detection, but a bulk ticker list has no symbol to key off, so
   * the FUTURES rail has to be fetched separately and merged.
   *
   * That second request is why this was originally deferred, hence the cache:
   * the X-Perp set is small and its prices feed list/preview use cases only —
   * never order execution, which goes through the account-scoped client.
   */
  private static xperpTickerCache: {
    at: number
    data: AllPricesResponse[]
  } | null = null
  private static readonly XPERP_TICKER_TTL = 60 * 1000

  private async getXperpTickers(): Promise<AllPricesResponse[]> {
    const cached = OKXExchange.xperpTickerCache
    if (cached && +new Date() - cached.at < OKXExchange.XPERP_TICKER_TTL) {
      return cached.data
    }
    // Never let this degrade the main SWAP list: on any failure fall back to
    // the (possibly stale) cache, else to nothing.
    const res = await this.client
      .getTickers({ instType: 'FUTURES' as InstrumentType })
      .catch(() => null)
    if (!res) {
      return cached?.data ?? []
    }
    const data = res
      .filter((t) => this.isXperpPair(t.instId))
      .map((t) => ({ pair: this.clearSymbol(t.instId), price: +t.last }))
    if (data.length) {
      OKXExchange.xperpTickerCache = { at: +new Date(), data }
    }
    return data
  }

  async getAllPrices(
    timeProfile = this.getEmptyTimeProfile(),
  ): Promise<BaseReturn<AllPricesResponse[]>> {
    timeProfile =
      (await this.checkLimits('getTickers', 3000, 10, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    return this.client
      .getTickers({ instType: this.instTypeParam() })
      .then(async (res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        if (res.length) {
          const prices = res.map((k) => ({
            pair: this.clearSymbol(k.instId),
            price: +k.last,
          }))
          // A futures client that resolved to SWAP is the global rail and is
          // missing the EU X-Perps; merge them in. An `isEuPerp` client already
          // asked for FUTURES above, so it needs no second fetch.
          if (this.futures && !this.isEuPerp) {
            const seen = new Set(prices.map((p) => p.pair))
            for (const xperp of await this.getXperpTickers()) {
              if (!seen.has(xperp.pair)) {
                prices.push(xperp)
              }
            }
          }
          return this.returnGood<AllPricesResponse[]>(timeProfile)(prices)
        }
        return this.handleOkxErrors(
          this.getAllPrices,
          timeProfile,
        )(new OKXError('Cannot found prices', 0))
      })
      .catch(
        this.handleOkxErrors(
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
  private async convertOrder(order?: OrderDetails): Promise<CommonOrder> {
    const orderStatus = (): OrderStatusType => {
      const { state } = order
      if (['live'].includes(state)) {
        return 'NEW'
      }
      if (['partially_filled'].includes(state)) {
        return 'PARTIALLY_FILLED'
      }
      if (state === 'filled') {
        return 'FILLED'
      }
      return 'CANCELED'
    }
    const orderType = (type: OrderDetails['ordType']): OrderTypeT => {
      if (type === 'limit') {
        return 'LIMIT'
      }
      if (type === 'market') {
        return 'MARKET'
      }
      return 'MARKET'
    }
    const size = order.accFillSz || order.fillSz || order.sz
    const price = +(order.avgPx ?? order.px) || +order.px
    // OKX states the fee on the order itself, as balance effects: `fee`/
    // `feeCcy` (negative = charged) and, for spot and margin, a SEPARATE
    // `rebate`/`rebateCcy` (positive = credited, "" when none). A maker fill
    // on a rebate tier reports `fee: "0"` and the credit only in `rebate`, so
    // both lines are netted into one signed cost (spec 067 §3.1). A filled
    // order's fee is settled, so its explicit 0 is a free fill (§2.3).
    const fee = normalizeOrderFees(
      [
        { amount: order.fee, asset: order.feeCcy },
        { amount: order.rebate, asset: order.rebateCcy },
      ],
      'charge-negative',
      { zero: order.state === 'filled' ? 'reported' : 'omitted' },
    )
    return {
      ...fee,
      symbol: this.clearSymbol(order.instId),
      orderId: order.ordId,
      clientOrderId: order.clOrdId,
      transactTime: +order.cTime,
      updateTime: +order.uTime,
      price: `${price}`,
      origQty: order.sz,
      executedQty: size,
      cummulativeQuoteQty: `${price * +size}`,
      status: orderStatus(),
      type: orderType(order.ordType),
      side: order.side === 'sell' ? 'SELL' : 'BUY',
      fills: [],
      //@ts-ignore
      reduceOnly: order.reduceOnly,
      positionSide: this.futures
        ? order.posSide === 'long'
          ? PositionSide.LONG
          : order.posSide === 'short'
            ? PositionSide.SHORT
            : PositionSide.LONG
        : undefined,
    }
  }

  private async convertPosition(
    position: AccountPosition,
  ): Promise<PositionInfo> {
    const isolated = position.mgnMode === 'isolated'
    const im = isolated ? position.margin : position.imr
    const mm = isolated ? '0' : position.margin
    return {
      symbol: this.clearSymbol(position.instId),
      initialMargin: im,
      maintMargin: mm,
      unrealizedProfit: position.upl,
      positionInitialMargin: im,
      openOrderInitialMargin: mm,
      leverage: position.lever,
      isolated,
      entryPrice: position.avgPx,
      maxNotional: '',
      positionSide:
        position.posSide === 'long'
          ? PositionSide.LONG
          : position.posSide === 'short'
            ? PositionSide.SHORT
            : +position.pos > 0
              ? PositionSide.LONG
              : PositionSide.SHORT,
      positionAmt: position.pos,
      notional: '',
      isolatedWallet: '',
      updateTime: +position.uTime,
      bidNotional: '',
      askNotional: '',
    }
  }

  /**
   * Handle errors from Bybit API<br/>
   *
   * If error code is in {@link BybitExchange#retryErrors} and attempt is less than {@link BybitExchange#retry} - retry action
   */
  protected handleOkxErrors<T>(
    cb: (...args: any[]) => Promise<T>,
    ...args: any[]
  ) {
    return async (
      e: Error & {
        code: number
        response?: string
        msg?: string
        data?: any
      },
    ) => {
      if (!e.message && e.msg) {
        e.message = e.msg
      }
      if (e?.data?.[0]?.sCode) {
        e.message = e.data[0].sMsg
      }
      if (e?.data?.[0]?.sMsg) {
        e.code = e.data[0].sCode
      }
      const tls =
        'Client network socket disconnected before secure TLS connection was established'.toLowerCase()
      const timeProfile: TimeProfile = args[args.length - 1]
      if (
        this.retryErrors.includes(`${e.code}`) ||
        e.response ||
        (e.message &&
          (e.message.toLowerCase().indexOf('fetch failed'.toLowerCase()) !==
            -1 ||
            e.message.toLowerCase().indexOf('socket hang up'.toLowerCase()) !==
              -1 ||
            e.message.toLowerCase().indexOf('getaddrinfo'.toLowerCase()) !==
              -1 ||
            e.message.toLowerCase().indexOf('ETIMEDOUT'.toLowerCase()) !== -1 ||
            e.message.toLowerCase().indexOf('ECONNRESET'.toLowerCase()) !==
              -1 ||
            e.message.toLowerCase().indexOf('EAI_AGAIN'.toLowerCase()) !== -1 ||
            e.message.toLowerCase().indexOf(tls) !== -1))
      ) {
        if (timeProfile.attempts < this.retry) {
          if (
            e.message.toLowerCase().indexOf('socket hang up'.toLowerCase()) !==
            -1
          ) {
            const time = 2000 + (timeProfile.attempts - 1) * 1000
            Logger.log(`OKX socket hang up wait ${time}s`)
            await sleep(time)
          }
          if (`${e.code}` === '50011') {
            const sleepTime = tooManyRequestsBackoff(timeProfile.attempts)
            Logger.log(`OKX Too many requests sleep ${sleepTime}ms, ${cb.name}`)
            await sleep(sleepTime)
          }
          if (
            e.message
              .toLowerCase()
              .indexOf('Requests too frequent'.toLowerCase()) !== -1
          ) {
            Logger.log(`OKX Requests too frequent sleep 10s, ${cb.name}`)
            await sleep(10000)
          }
          if (
            e.message.toLowerCase().indexOf('ECONNRESET'.toLowerCase()) !== -1
          ) {
            Logger.log(`OKX Connection reset wait 10s, ${cb.name}`)
            await sleep(10000)
          }
          if (
            e.message.toLowerCase().indexOf('EAI_AGAIN'.toLowerCase()) !== -1
          ) {
            Logger.log(`OKX EAI_AGAIN wait 10s, ${cb.name}`)
            await sleep(10000)
          }
          if (
            e.message.toLowerCase().indexOf('getaddrinfo'.toLowerCase()) !== -1
          ) {
            Logger.log(`OKX getaddrinfo wait 2s, ${cb.name}`)
            await sleep(3000)
          }
          if (e.message.toLowerCase().indexOf(tls) !== -1) {
            Logger.log(`OKX Timeout wait 10s tls error, ${cb.name}`)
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
        const symbol = (args[0] as { symbol?: unknown } | undefined)?.symbol
        if (`${e.code}` === '51001' && typeof symbol === 'string') {
          // Name the instId we actually sent, so a recurrence says whether we
          // built it wrong or OKX does not serve it. A stale X-Perp entry (its
          // expiry tag rolled) is dropped so the next call refetches.
          const instId = this.updateSymbol(symbol)
          Logger.warn(
            `OKX 51001 on ${cb.name} for ${symbol}: sent instId ${instId}, X-Perp map ${OKXExchange.xperpMap.size} rows`,
          )
          if (this.isXperpPair(symbol)) {
            OKXExchange.xperpMapLoaded = 0
          }
        }
        return this.returnBad(timeProfile)(new Error(message))
      }
    }
  }

  /**
   * Check info from binance provider about limits and set them to {@link BybitExchange#info}
   * If limits exceeded - call {@link BybitExchange} function to wait to reset limits
   */
  protected async checkLimits(
    id: string,
    frame: number,
    frameCount: number,
    timeProfile?: TimeProfile,
  ): Promise<TimeProfile | void> {
    if (timeProfile) {
      timeProfile = this.startProfilerTime(timeProfile, 'queue')
    }
    // Private endpoints are limited per account at OKX: count them in this
    // account's own bucket, never in one shared by every account here.
    const accountLimit = this.key ? limitHelper.okxPrivateLimit(id) : null
    const bucket = accountLimit ? `${this.limitAccountRef()}|${id}` : id
    const limitInstance = new limitHelper.Limit()
    const limit = await limitInstance.addMethod(
      bucket,
      accountLimit?.frame ?? frame,
      accountLimit?.frameCount ?? frameCount,
      !!accountLimit,
    )
    if (limit > 0) {
      await sleep(limit)
      await this.checkLimits(id, frame, frameCount)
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
    // The SYMBOL HINT is load-bearing here, exactly as in getNewCandles /
    // getHistoricCandles / futures_changeLeverage. `ensureXperpMap` bails out
    // early unless the instance is an EU-perp one OR the hint says the symbol
    // is an X-Perp — and main-app's hourly funding cron builds this exchange
    // with `choose('', '')`, a KEYLESS instance whose `okxSource` is never set,
    // so `isEuPerp` is false. Without the hint the map stayed empty, and
    // `updateSymbol` fell through to `xperpMap.get(s) ?? s` and handed OKX the
    // bare instFamily.
    //
    // Observed in production, hourly and identically:
    //   instId=SOL-USD_UM_XPERP      → 51001 "Instrument ID … doesn't exist"
    //   instId=SOL-USD_UM_XPERP-310404 → code 0, real funding rates
    // The same shape hit XRP-USD_UM_XPERP. It is not one poisoned registry
    // entry — it is every X-Perp symbol that ever holds a position, and while it
    // fails NO funding events are published for that symbol at all.
    //
    // The global (keyless) okx.com host does serve these: verified 2026-08-24,
    // `instType=FUTURES` returns 146 live `ruleType=xperp` rows including
    // SOL-USD_UM_XPERP → SOL-USD_UM_XPERP-310404. That is the same rail
    // getXperpTickers already relies on for anonymous price lists.
    await this.ensureXperpMap(false, symbol)
    timeProfile =
      (await this.checkLimits('getFundingRateHistory', 3000, 5, timeProfile)) ||
      timeProfile
    timeProfile = this.startProfilerTime(timeProfile, 'exchange')
    const params: {
      instId: string
      before?: string
      after?: string
      limit?: string
    } = {
      instId: this.updateSymbol(symbol),
      limit: `${limit ?? 100}`,
    }
    // OKX: `before` returns records newer than the fundingTime, `after` older
    if (typeof from !== 'undefined') {
      params.before = `${from}`
    }
    if (typeof to !== 'undefined') {
      params.after = `${to}`
    }
    return this.client
      .getFundingRateHistory(params)
      .then((res) => {
        timeProfile = this.endProfilerTime(timeProfile, 'exchange')
        return this.returnGood<FundingRateResponse[]>(timeProfile)(
          (res ?? []).map((r) => ({
            symbol,
            fundingRate: parseFloat(r.realizedRate ?? r.fundingRate),
            fundingTime: +r.fundingTime,
          })),
        )
      })
      .catch(
        this.handleOkxErrors(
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

export default OKXExchange
