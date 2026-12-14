import { Exchange } from '../../abstractExchange'
import {
  BaseReturn,
  BuilderApprovedUser,
  CommonOrder,
  FreeAsset,
  Futures,
  FundingRateResponse,
  MarginType,
  OrderTypes,
  OrderTypeT,
  PositionSide,
  StatusEnum,
} from '../../types'
import { AsterClient, AsterParams, isAsterDemo } from './asterClient'
import AsterExchange, {
  AsterApiPaths,
  AsterOrder,
  AsterSymbol,
  asterConvertOrder,
  isAsciiSymbol,
} from './index'
import { asterSpotLimit } from './limit'
import { sleep } from '../../../utils/sleepUtils'

/**
 * Builder fee we attach to a free user's SPOT orders on mainnet, as a
 * fraction (0.07 %), the same as Hyperliquid spot. Aster caps a spot builder
 * approval at 1 % on mainnet (docs).
 */
export const ASTER_SPOT_BUILDER_FEE = 0.0007

/**
 * Testnet caps a spot builder approval at 0.01 % (`Exceed max builder fee
 * rate: 0.0001`), so with `ASTERENV=demo` spot orders carry this instead and
 * the whole approve → order → fee flow can run on testnet.
 */
export const ASTER_SPOT_TESTNET_BUILDER_FEE = 0.0001

/** The spot builder fee for the environment (same switch as the hosts). */
export const asterSpotBuilderFee = (demo = isAsterDemo()) =>
  demo ? ASTER_SPOT_TESTNET_BUILDER_FEE : ASTER_SPOT_BUILDER_FEE

/**
 * A spot MARKET order answers `NEW` with nothing executed and fills a few ms
 * later (testnet, live): unlike perps, the placement answer is not the fill.
 * The order is read back up to this many times, this far apart, before the
 * `NEW` answer is handed on (the user stream and the order poll then settle
 * it as for any resting order).
 */
export const ASTER_SPOT_MARKET_SETTLE_READS = 4
export const ASTER_SPOT_MARKET_SETTLE_MS = 250
export const ASTER_SPOT_MARKET_SETTLE_CAP_MS = 2000

export const ASTER_SPOT_PATHS: AsterApiPaths = {
  exchangeInfo: '/api/v3/exchangeInfo',
  tickerPrice: '/api/v3/ticker/price',
  bookTicker: '/api/v3/ticker/bookTicker',
  klines: '/api/v3/klines',
  aggTrades: '/api/v3/aggTrades',
  order: '/api/v3/order',
  openOrders: '/api/v3/openOrders',
  allOpenOrders: '/api/v3/allOpenOrders',
  userTrades: '/api/v3/userTrades',
  commissionRate: '/api/v3/commissionRate',
  builder: '/api/v3/builder',
}

/**
 * A spot symbol NAME we list: printable ASCII and no underscore. Aster spot
 * also lists short-lived outcome markets (`BTC_UP_DOWN_15M_<ts>_NUSDT`,
 * `EVENT4_<TEAM>_WIN_YUSDT`): every one of them has an underscore, and no
 * ordinary pair does.
 */
export const isAsterSpotSymbolName = (symbol: string) =>
  isAsciiSymbol(symbol) && !`${symbol}`.includes('_')

/**
 * An exchange-info row we list: trading, an ordinary name, and
 * `symbolType` 0 (ordinary; outcome markets are 1). The name rule stays even
 * with the flag: one outcome market was seen with `symbolType` 0.
 */
export const isAsterSpotListed = (s: AsterSymbol) =>
  s.status === 'TRADING' &&
  isAsterSpotSymbolName(s.symbol) &&
  (s.symbolType === undefined || s.symbolType === null || +s.symbolType === 0)

/**
 * Aster spot (`aster`): the same agent wallet, signature and nonce floor as
 * the perpetuals adapter, on the spot host (`/api/v3/*`). Everything that is
 * not spot-specific (limits, retry and refusal policy, the placement safety
 * of `placeOrder`, fees from trades, account fills, the agent list) is the
 * perpetuals code, reached through its `api`/`limiter`/`market` hooks.
 *
 * The agent list lives on the futures host only, so a second client signs
 * that one read. Both clients sign with the same agent, so their nonces come
 * from the one per-agent floor.
 */
class AsterSpotExchange extends AsterExchange implements Exchange {
  /** Signs `/fapi/v3/agent` (the only agent list Aster has). */
  futuresClient: AsterClient
  protected override market = 'spot' as const
  protected override api = ASTER_SPOT_PATHS
  protected override limiter = asterSpotLimit

  constructor(
    _futures: Futures,
    key: string,
    secret: string,
    passphrase?: string,
    environment?: string,
    keysType?: unknown,
    okxSource?: string,
    code?: string,
    bybitHost?: unknown,
    subaccount?: boolean,
  ) {
    super(
      Futures.null,
      key,
      secret,
      passphrase,
      environment,
      keysType,
      okxSource,
      code,
      bybitHost,
      subaccount,
    )
    this.futuresClient = this.client
    this.client = new AsterClient({
      user: key,
      agentKey: secret,
      market: 'spot',
    })
  }

  protected override get supported() {
    return true
  }

  protected override get agentClient(): AsterClient {
    return this.futuresClient
  }

  /** Futures-only methods answer this on spot. */
  protected override errorFutures<T>(timeProfile = this.getEmptyTimeProfile()) {
    return this.returnBad(timeProfile)(
      new Error('Method not supported'),
    ) as BaseReturn<T>
  }

  protected override isListed(s: AsterSymbol) {
    return isAsterSpotListed(s)
  }

  protected override isListedName(symbol: string) {
    return isAsterSpotSymbolName(symbol)
  }

  protected override get builderFeeRate() {
    return asterSpotBuilderFee(this.demo)
  }

  /** `GET /api/v3/account` balances, as the venue reports them. */
  override async getBalance(): Promise<BaseReturn<FreeAsset>> {
    return this.run('getBalance', 5, 0, async () => {
      const r = await this.client.signedRequest<{
        balances?: { asset: string; free: string; locked: string }[]
      }>('GET', '/api/v3/account')
      return (r.data?.balances ?? []).map((b) => ({
        asset: b.asset,
        free: parseFloat(`${b.free}`),
        locked: parseFloat(`${b.locked}`),
      }))
    })
  }

  override async getFundingRateHistory(): Promise<
    BaseReturn<FundingRateResponse[]>
  > {
    return this.notSupported()
  }

  /**
   * Spot order params in wire (= signed) order. MARKET sells and buys by base
   * `quantity` (the platform sizes every order in base); `reduceOnly`,
   * `positionSide` and the response type do not exist on spot.
   */
  override orderParams(order: {
    symbol: string
    side: OrderTypes
    quantity: number
    price: number
    newClientOrderId?: string
    type?: OrderTypeT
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
    return { ...p, ...this.builderParams() }
  }

  override async openOrder(order: {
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
    const placed = await this.placeOrder(
      this.orderParams(order),
      order.symbol,
      order.newClientOrderId,
    )
    if (
      placed.status !== StatusEnum.ok ||
      order.type !== 'MARKET' ||
      !this.isWorking(placed.data.status)
    ) {
      return placed
    }
    return this.settleMarket(order.symbol, placed)
  }

  /** Pause between settle reads; tests set 0. */
  marketSettleMs = ASTER_SPOT_MARKET_SETTLE_MS
  /** Total time the read-back may take; past it the placement is handed on. */
  marketSettleCapMs = ASTER_SPOT_MARKET_SETTLE_CAP_MS

  private isWorking(status: string) {
    return status === 'NEW' || status === 'PARTIALLY_FILLED'
  }

  /**
   * Read a just-placed MARKET order back until it is no longer working
   * (see {@link ASTER_SPOT_MARKET_SETTLE_READS}). The read carries the fill
   * price and the fee from the order's trades.
   *
   * Bounded on purpose: each read is ONE signed GET (no retry loop, no rate
   * limit waits) and the whole read-back stops at
   * {@link ASTER_SPOT_MARKET_SETTLE_CAP_MS}. The order is already placed; a
   * slow or refusing venue must not hold the placement answer. On a failed
   * read or the cap, the placement answer (NEW) is handed on as it is, never
   * a fill, and the user stream / order poll settle it as any resting order.
   */
  private async settleMarket(
    symbol: string,
    placed: BaseReturn<CommonOrder> & { status: StatusEnum.ok },
  ): Promise<BaseReturn<CommonOrder>> {
    const deadline = Date.now() + this.marketSettleCapMs
    const left = () => deadline - Date.now()
    let last: BaseReturn<CommonOrder> = placed
    for (let i = 0; i < ASTER_SPOT_MARKET_SETTLE_READS; i++) {
      // The fill lands ms after the answer (live: ~25 ms): read soon first.
      const pause = i === 0 ? this.marketSettleMs / 5 : this.marketSettleMs
      await sleep(Math.min(pause, Math.max(0, left())))
      if (left() <= 0) break
      const read = await this.readOnce(
        symbol,
        placed.data.clientOrderId,
        left(),
      )
      if (!read) break
      last = this.returnGood<CommonOrder>(placed.timeProfile)(read)
      if (!this.isWorking(read.status)) break
    }
    return last
  }

  /**
   * One signed order read, then (if it traded) its trades for the fee, each
   * raced against what is left of `capMs`. Order read failed, refused or
   * capped → undefined. Fee read failed or capped → the order as read,
   * without fee fields (the caller keeps its estimate, as in withFees). A
   * read that loses the race finishes in the background and is dropped.
   */
  private async readOnce(
    symbol: string,
    clientOrderId: string,
    capMs: number,
  ): Promise<CommonOrder | undefined> {
    const deadline = Date.now() + capMs
    const order = await this.capped(
      this.client
        .signedRequest<AsterOrder>('GET', this.api.order, {
          symbol,
          origClientOrderId: clientOrderId,
        })
        .then((r) => r.data),
      deadline - Date.now(),
    )
    if (!order) return undefined
    const withFees = await this.capped(
      this.withFees(order),
      deadline - Date.now(),
    )
    return withFees ?? asterConvertOrder(order)
  }

  private async capped<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
    if (ms <= 0) {
      p.catch(() => undefined)
      return undefined
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const cap = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), ms)
    })
    try {
      return await Promise.race([p.catch(() => undefined), cap])
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Aster has no builder-side list of SPOT approvals: the futures list does
   * not carry them and the spot host has no such endpoint. A spot approval is
   * checked per connection with {@link getAffiliate} (`GET /api/v3/builder`).
   */
  override async getBuilderApprovedUsers(): Promise<
    BaseReturn<BuilderApprovedUser[]>
  > {
    return this.returnBad(this.getEmptyTimeProfile())(
      new Error(
        'Method not supported: Aster has no builder approved-user list for spot; check each connection with getAffiliate',
      ),
    ) as BaseReturn<BuilderApprovedUser[]>
  }
}

export default AsterSpotExchange
