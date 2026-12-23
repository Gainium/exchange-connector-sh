/**
 * Calendar months. Every other candle width is a fixed step from an anchor; a
 * month is not, so it is the one width a bar's open cannot be divided out of.
 */

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * What the width tables hold for a month: the shortest one, so that a page
 * priced by it never spans more months than it has room for. It also marks a
 * `step` as a calendar month, and never places a bar (spec 070 §4.5).
 */
export const MONTH_STEP_MS = 28 * DAY_MS

/** Opening of the UTC calendar month containing `t`. */
export const utcMonthStart = (t: number): number => {
  const d = new Date(t)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)
}

/** Opening of the month after the one containing `t`. */
export const nextUtcMonth = (t: number): number => {
  const d = new Date(t)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)
}
