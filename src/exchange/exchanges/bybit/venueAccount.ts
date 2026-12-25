import type { VenueAccount, VenueAccountPosition } from '../../types'

/** Spec 073: linear contracts settle in one of these two coins. */
export const VENUE_ACCOUNT_SETTLE_COINS = ['USDT', 'USDC'] as const

/** The venue's figure as given; missing or blank is unknown, never zero. */
const figure = (v: unknown): string | null =>
  v === undefined || v === null || `${v}`.trim() === '' ? null : `${v}`

/** The symbol and side Bybit expects, or null when the request is not usable. */
export const venueAccountRequest = (
  symbol?: string,
  side?: string,
): { symbol: string; side: 'Buy' | 'Sell' } | null => {
  const s = `${symbol ?? ''}`.toUpperCase()
  const d = `${side ?? ''}`.toLowerCase()
  if (!/^[A-Z0-9]+$/.test(s) || (d !== 'buy' && d !== 'sell')) {
    return null
  }
  return { symbol: s, side: d === 'buy' ? 'Buy' : 'Sell' }
}

export const venueAccountUsdt = (
  coin?: Partial<Record<keyof NonNullable<VenueAccount['usdt']>, unknown>>,
): VenueAccount['usdt'] =>
  coin
    ? {
        walletBalance: figure(coin.walletBalance),
        equity: figure(coin.equity),
        unrealisedPnl: figure(coin.unrealisedPnl),
        spotBorrow: figure(coin.spotBorrow),
        locked: figure(coin.locked),
      }
    : null

export const venueAccountSpotLimit = (
  r: Partial<Record<keyof VenueAccount['spotLimit'], unknown>>,
): VenueAccount['spotLimit'] => ({
  symbol: figure(r?.symbol),
  side: figure(r?.side),
  spotMaxTradeAmount: figure(r?.spotMaxTradeAmount),
  maxTradeAmount: figure(r?.maxTradeAmount),
})

/** Open positions only (size other than 0), whatever their status. */
export const venueAccountPositions = (
  rows: Partial<Record<keyof VenueAccountPosition, unknown>>[],
  settleCoin: string,
): VenueAccountPosition[] =>
  rows
    .filter((p) => Number(p.size) !== 0)
    .map((p) => ({
      symbol: `${p.symbol}`,
      settleCoin,
      side: figure(p.side),
      size: figure(p.size),
      positionIdx: Number(p.positionIdx ?? 0),
      positionStatus: figure(p.positionStatus),
      avgPrice: figure(p.avgPrice),
      positionValue: figure(p.positionValue),
      markPrice: figure(p.markPrice),
      liqPrice: figure(p.liqPrice),
      leverage: figure(p.leverage),
      unrealisedPnl: figure(p.unrealisedPnl),
      createdTime: figure(p.createdTime),
      updatedTime: figure(p.updatedTime),
    }))
