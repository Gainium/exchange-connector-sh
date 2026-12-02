/**
 * Binance spot's price band for a pair, from its `PERCENT_PRICE_BY_SIDE`
 * filter, in the shape `ExchangeInfo.priceMultiplier` carries.
 *
 * Binance spot refuses a limit order outside that band with
 * `Filter failure: PERCENT_PRICE_BY_SIDE`, a message that names no limit, so
 * main-app learns the band from the pair's exchange info. What it needs is the
 * limit on an order still AHEAD of the price: a sell above it is capped by
 * `askMultiplierUp`, a buy below it by `bidMultiplierDown` (multiples of the
 * 5-minute average price). `decimals` is left unset: it is a price step only
 * Bitget futures fills in.
 *
 * Null when the pair has no such filter or its multipliers are unusable.
 */
export function binanceSpotPriceMultiplier(
  filters: ReadonlyArray<{ filterType?: string }> | null | undefined,
): { up: number; down: number } | undefined {
  const f = (filters ?? []).find(
    (filt) => filt?.filterType === 'PERCENT_PRICE_BY_SIDE',
  ) as { askMultiplierUp?: string; bidMultiplierDown?: string } | undefined
  if (!f) {
    return undefined
  }
  const up = parseFloat(`${f.askMultiplierUp}`)
  const down = parseFloat(`${f.bidMultiplierDown}`)
  if (!(up > 1) || !(down > 0 && down < 1)) {
    return undefined
  }
  return { up, down }
}
