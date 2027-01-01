/**
 * Normalising the fee a venue says it charged for an order.
 *
 * Every venue reports this differently — a different field name, a different
 * sign convention, and a different way (or no way) of naming the currency it
 * came out of. What they have in common is that the number is an OBSERVATION.
 * `deal.commission` has always been an estimate (`qty * price * storedFeeRate`)
 * and an estimate is only ever as good as the stored rate — which can silently
 * stop matching what the venue charges, as a stale published fee ladder was
 * found to have done. An observed fee cannot go stale that way.
 *
 * The rules this module enforces, so that no venue mapper has to re-derive
 * them:
 *
 * 1. **A fee we cannot observe is omitted, never reported as 0.** Callers keep
 *    their existing estimate when the field is absent; a `0` would tell them
 *    the order was free. This is the single most important property here.
 * 2. **Net cost, by the venue's own sign — a rebate stays a rebate.** OKX and
 *    Bitget classic report a charge as a NEGATIVE number (money leaving the
 *    account) and a rebate as a positive one. Hyperliquid, Binance, Bybit,
 *    KuCoin, Coinbase and Bitget UTA do the opposite. Each caller states which
 *    (`FeeSign`). `feePaid` is the signed cost: positive for a charge,
 *    NEGATIVE for a maker rebate the venue credited. A rebate used to be
 *    dropped here, and the consumer then booked its stored-rate ESTIMATE — a
 *    charge — for a fill that had paid the trader.
 * 2b. **A reported zero is a zero, where the venue really reports one.** Some
 *    venues send `0` for "not settled yet" or through a deprecated field; others
 *    state a free fill as `0`. The mapper says which (`FeeZero`, default
 *    `'omitted'`); only `'reported'` lets an explicit `0` through as
 *    `feePaid: "0"`. A blank or missing field is never a zero.
 * 3. **The currency is stated, never assumed.** Where the venue names the
 *    currency we pass its ticker through as `feeAsset`. Where the venue names
 *    a side of the pair instead (Kraken's `oflags`), the mapper sets `feeSide`.
 *    Where more than one asset was charged — a partial BNB/BGB deduction — the
 *    whole list goes in `feeBreakdown` and `feePaid` is deliberately left
 *    unset, so a consumer that reads only `feePaid` cannot mistake one leg for
 *    the whole cost.
 */

export type OrderFeeFields = {
  feePaid?: string
  feeAsset?: string
  feeBreakdown?: { asset: string; amount: string }[]
}

/**
 * Which way round the venue writes a charge. There is no default: getting it
 * wrong turns every rebate into a fee, so each mapper has to say.
 */
export type FeeSign = 'charge-positive' | 'charge-negative'

/**
 * What an explicit `0` from this venue means (spec 067 §2.3). `'omitted'`: not
 * a statement (unsettled, or a deprecated field) — report nothing, so the
 * consumer keeps its estimate. `'reported'`: the venue settled the fill and
 * says it was free — report `feePaid: "0"`.
 */
export type FeeZero = 'reported' | 'omitted'

export type FeeOptions = { zero?: FeeZero }

/** One raw fee line as a venue reported it, before any normalisation. */
export type RawFeeEntry = {
  /** The venue's own number, signed by the venue's convention (`FeeSign`). */
  amount: string | number | undefined | null
  /** The venue's own currency ticker, when it names one. */
  asset: string | undefined | null
}

/**
 * The venue's number as a signed cost: positive for a charge, negative for a
 * rebate, `0` for an explicit zero. `undefined` when there is nothing usable —
 * a missing, blank or non-numeric field is "not observed", never a zero.
 */
function signedCost(
  amount: RawFeeEntry['amount'],
  sign: FeeSign,
): number | undefined {
  if (amount === undefined || amount === null || `${amount}`.trim() === '') {
    return undefined
  }
  const n = Number(amount)
  if (!Number.isFinite(n)) {
    return undefined
  }
  // `+ 0` turns -0 into 0 so a negated zero never prints as "-0".
  return (sign === 'charge-negative' ? -n : n) + 0
}

/**
 * Collapse a venue's fee lines into the `CommonOrder` fee fields.
 *
 * Lines in the same currency are netted (a partially filled order settles fee
 * per trade, and one order can carry both a taker fee and a maker rebate, or
 * OKX's separate `fee` and `rebate` lines). A currency that nets to a rebate is
 * kept, negative. A currency that nets to exactly zero carries nothing; when
 * every line does, the order reports `feePaid: "0"` only under
 * `zero: 'reported'`, in the first line's currency: OKX spot states a zero fee
 * and a zero rebate in two coins, and a consumer cannot book a zero without one
 * (spec 087). Lines in different currencies are kept apart — they
 * cannot be added, and converting them here would mean inventing an FX rate.
 */
export function normalizeOrderFees(
  entries: RawFeeEntry[],
  sign: FeeSign,
  opts: FeeOptions = {},
): OrderFeeFields {
  const byAsset = new Map<string, number>()
  for (const entry of entries ?? []) {
    const cost = signedCost(entry?.amount, sign)
    if (cost === undefined) {
      continue
    }
    const asset = `${entry?.asset ?? ''}`.trim().toUpperCase()
    if (!asset) {
      // A currency-less line is unbookable: we would have to guess which side
      // of the pair it came from. Mappers that CAN answer that question do so
      // by setting `feeSide` themselves.
      continue
    }
    byAsset.set(asset, (byAsset.get(asset) ?? 0) + cost)
  }
  const assets = [...byAsset.entries()].filter(([, amount]) => amount !== 0)
  if (assets.length === 0) {
    if (opts.zero !== 'reported' || byAsset.size === 0) {
      return {}
    }
    return { feePaid: '0', feeAsset: [...byAsset.keys()][0] }
  }
  if (assets.length === 1) {
    const [asset, amount] = assets[0]
    return { feePaid: `${amount}`, feeAsset: asset }
  }
  return {
    feeBreakdown: assets.map(([asset, amount]) => ({
      asset,
      amount: `${amount}`,
    })),
  }
}

/**
 * The single-line form, for the venues that report one fee and one currency on
 * the order itself (OKX `fee`/`feeCcy`, KuCoin `fee`/`feeCurrency`, Bitget
 * futures `fee`/`marginCoin`).
 */
export function normalizeOrderFee(
  amount: RawFeeEntry['amount'],
  asset: RawFeeEntry['asset'],
  sign: FeeSign,
  opts: FeeOptions = {},
): OrderFeeFields {
  return normalizeOrderFees([{ amount, asset }], sign, opts)
}

/**
 * The form for venues that name a SIDE of the pair rather than a ticker.
 *
 * Coinbase settles every fee in the quote currency and so has no fee-currency
 * field at all; Bybit's derivatives fee is always in the settle coin. Naming
 * the side directly avoids having to split the symbol string to recover a
 * ticker we would only map back to a side anyway.
 */
export function normalizeSidedOrderFee(
  amount: RawFeeEntry['amount'],
  feeSide: 'base' | 'quote',
  sign: FeeSign,
  opts: FeeOptions = {},
): { feePaid?: string; feeSide?: 'base' | 'quote' } {
  const cost = signedCost(amount, sign)
  if (cost === undefined || (cost === 0 && opts.zero !== 'reported')) {
    return {}
  }
  return { feePaid: `${cost}`, feeSide }
}
