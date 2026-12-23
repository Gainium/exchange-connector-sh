import { StatusEnum } from '../types'
import type { BaseReturn, CandleResponse, TimeProfile } from '../types'
import { aggregateCandles } from '../exchanges/bitget/uta'
import { MONTH_STEP_MS, nextUtcMonth, utcMonthStart } from './candleMonth'
import { pageCandleRange } from './candlePager'

const WEEK_MS = 7 * 24 * 60 * 60 * 1000
/** Weeks open on Monday; the epoch was a Thursday. */
const WEEK_OFFSET_MS = 4 * 24 * 60 * 60 * 1000

/**
 * The error for an interval missing from an adapter's own table, or
 * `undefined` when the table has it. Substituting another width instead would
 * hand the caller bars it cannot tell apart from the ones it asked for (spec
 * 069 §1.1d). `interval` is a raw query string, hence the own-property check.
 */
export const unsupportedInterval = (
  venue: string,
  interval: string,
  table: object,
): Error | undefined =>
  Object.prototype.hasOwnProperty.call(table, interval)
    ? undefined
    : new Error(`${venue} does not support the ${interval} candle interval`)

/**
 * Candles of a width the venue does not serve, merged from a finer one that
 * divides it (spec 069 §4). The base read is widened to whole buckets at both
 * ends, so only a bucket that is still open can come back partial.
 */
export async function readMergedCandles(input: {
  /** Window as the caller sent it: may be absent, may be a numeric string. */
  from?: number
  to?: number
  /** Keep at most this many bars, the newest. Required when `from` is absent. */
  maxBars?: number
  /** Merged and base bar widths in ms; `MONTH_STEP_MS` is a calendar month. */
  step: number
  baseStep: number
  /** Most base bars one `read` returns. */
  pageSize: number
  /**
   * The oldest base bar the venue still holds opens here. A merged bar that
   * opens before it has lost its start and is left out (spec 070 §4.4).
   */
  heldFrom?: number
  timeProfile: TimeProfile
  /** Base bars opening in `[from, to]`, both ends inclusive. */
  read: (
    from: number,
    to: number,
    timeProfile: TimeProfile,
  ) => Promise<BaseReturn<CandleResponse[]>>
  done: (
    candles: CandleResponse[],
    timeProfile: TimeProfile,
  ) => BaseReturn<CandleResponse[]>
}): Promise<BaseReturn<CandleResponse[]>> {
  const { step, baseStep, pageSize, heldFrom = 0, read, done } = input
  const maxBars = input.maxBars ? +input.maxBars : undefined
  const to = input.to ? +input.to : Date.now()
  const from = Math.max(
    input.from ? +input.from : 0,
    maxBars ? to - maxBars * step : 0,
  )
  const offset = step === WEEK_MS ? WEEK_OFFSET_MS : 0
  const monthly = step === MONTH_STEP_MS
  const bucket = (t: number) =>
    monthly ? utcMonthStart(t) : Math.floor((t - offset) / step) * step + offset

  let timeProfile = input.timeProfile
  let failed: BaseReturn<CandleResponse[]> | undefined
  try {
    const base = await pageCandleRange({
      from: bucket(from),
      // The last base bar to OPEN in the bucket: bounds are inclusive.
      to: (monthly ? nextUtcMonth(to) : bucket(to) + step) - baseStep,
      step: baseStep,
      pageSize,
      fetchPage: async (start, end) => {
        const page = await read(start, end, timeProfile)
        if (page.status === StatusEnum.notok) {
          failed = page
          throw new Error(page.reason)
        }
        timeProfile = page.timeProfile
        return page.data
      },
    })
    const merged = aggregateCandles(base, step, offset > 0, true).filter(
      (c) => c.time >= from && c.time >= heldFrom,
    )
    return done(maxBars ? merged.slice(-maxBars) : merged, timeProfile)
  } catch (e) {
    if (failed) {
      return failed
    }
    throw e
  }
}
