process.env.NODE_ENV = 'testing'

/**
 * Spec 071 — a Bitget futures bar read just after its close is the finished
 * bar. `history-candles` serves the newest closed bar before its rollup is
 * done; the recent `candles` endpoint has it right, plus the forming bar.
 *
 * Run: `npm test` (mocha). No network / auth — both endpoints are stubbed.
 */
import { describe, it } from 'mocha'
import { ExchangeIntervals, Futures, StatusEnum } from '../../types'
import { timeIntervalMap } from '../okx'
import BitgetExchange from './index'

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const FULL = '100'
const SHORT = '40'

const GRANULARITY: Record<string, ExchangeIntervals> = {
  '1m': ExchangeIntervals.oneM,
  '3m': ExchangeIntervals.threeM,
  '5m': ExchangeIntervals.fiveM,
  '15m': ExchangeIntervals.fifteenM,
  '30m': ExchangeIntervals.thirtyM,
  '1H': ExchangeIntervals.oneH,
  '2H': ExchangeIntervals.twoH,
  '4H': ExchangeIntervals.fourH,
  '6Hutc': ExchangeIntervals.sixH,
  '12Hutc': ExchangeIntervals.twelveH,
  '1Dutc': ExchangeIntervals.oneD,
  '3Dutc': ExchangeIntervals.threeD,
  '1Wutc': ExchangeIntervals.oneW,
}
const WIDTHS = [...Object.values(GRANULARITY), ExchangeIntervals.eightH]

/** Mondays, for the weekly bar; every other width divides the epoch. */
const openOf = (t: number, width: number) => {
  const shift = width === 7 * DAY ? 4 * DAY : 0
  return Math.floor((t - shift) / width) * width + shift
}

const widthOf = (granularity: string) => {
  const interval = GRANULARITY[granularity]
  if (!interval) {
    throw new Error(`unexpected granularity ${granularity}`)
  }
  return timeIntervalMap[interval]
}

function venue(now: number) {
  const ex: any = new BitgetExchange(Futures.usdm, '', '', '')
  const calls = { recent: 0, history: 0, limits: [] as string[] }
  ex.checkLimits = async (name: string, _c?: number, tp?: any) => {
    calls.limits.push(name)
    return tp
  }
  ex.isRealitySymbol = async () => false
  const row = (t: number, v: string) => [`${t}`, '1', '2', '0', '1', v, v]
  ex.client = {
    // Closed bars only; the newest two are short, so 8h sees one as well.
    getFuturesHistoricCandles: async (p: any) => {
      calls.history++
      const width = widthOf(p.granularity)
      const newest = openOf(now, width) - width
      const rows: string[][] = []
      for (
        let t = Math.min(openOf(+p.endTime, width) - width, newest);
        t >= +p.startTime && rows.length < +p.limit;
        t -= width
      ) {
        rows.unshift(row(t, t >= newest - width ? SHORT : FULL))
      }
      return { code: '00000', msg: 'success', data: rows }
    },
    getFuturesCandles: async (p: any) => {
      calls.recent++
      const width = widthOf(p.granularity)
      const forming = openOf(now, width)
      const data = Array.from({ length: +p.limit }, (_, i) =>
        row(
          forming - (+p.limit - 1 - i) * width,
          i === +p.limit - 1 ? '1' : FULL,
        ),
      )
      return { code: '00000', msg: 'success', data }
    },
  }
  return { ex, calls }
}

function ok(label: string, cond: boolean, detail: () => string) {
  if (!cond) {
    throw new Error(`${label}: ${detail()}`)
  }
}

async function read(ex: any, i: ExchangeIntervals, from?: number, to?: number) {
  const res = await ex.getCandles('BTCUSDT', i, from, to)
  ok('status', res.status === StatusEnum.ok, () => `${res.reason}`)
  return res.data as { time: number; volume: string }[]
}

describe('bitget futures just-closed bars (spec 071)', () => {
  for (const interval of WIDTHS) {
    it(`§4.1 ${interval}: the newest closed bar is the finished one`, async () => {
      const now = Date.now()
      const width = timeIntervalMap[interval]
      const { ex } = venue(now)
      const forming = openOf(now, width)
      const bars = await read(ex, interval, forming - 5 * width, now)
      const bar = bars.find((b) => b.time === forming - width)
      const full = interval === ExchangeIntervals.eightH ? 200 : 100
      ok('volume', +(bar?.volume ?? 0) === full, () => JSON.stringify(bars))
      ok(
        'no repeats, in order',
        bars.every((b, i) => !i || b.time - bars[i - 1].time === width),
        () => JSON.stringify(bars.map((b) => b.time)),
      )
    })
  }

  it('§4.1 also when no window is named by the end', async () => {
    const now = Date.now()
    const { ex } = venue(now)
    const bars = await read(ex, ExchangeIntervals.oneH, now - 5 * HOUR)
    ok('volume', bars[bars.length - 1]?.volume === FULL, () =>
      JSON.stringify(bars),
    )
  })

  it('§4.1 also when the window ends at the open of the last bar', async () => {
    // Just after a Monday 00:00 UTC close, where every width has just closed.
    // Later in the week the last weekly bar opened too long ago for §4.1.
    const now = Date.UTC(2026, 11, 21, 0, 5)
    const realNow = Date.now
    Date.now = () => now
    try {
      for (const interval of Object.values(GRANULARITY)) {
        const width = timeIntervalMap[interval]
        const { ex } = venue(now)
        const last = openOf(now, width) - width
        const bars = await read(ex, interval, last - 5 * width, last)
        const bar = bars.find((b) => b.time === last)
        ok(interval, bar?.volume === FULL, () => JSON.stringify(bars))
      }
    } finally {
      Date.now = realNow
    }
  })

  it('§4.3 the forming bar stays out, except at 6h, 12h and 3d', async () => {
    const now = Date.now()
    for (const interval of Object.values(GRANULARITY)) {
      const width = timeIntervalMap[interval]
      const { ex } = venue(now)
      const bars = await read(ex, interval, openOf(now, width) - 5 * width, now)
      const has = bars.some((b) => b.time + width > now)
      const should =
        interval === ExchangeIntervals.sixH ||
        interval === ExchangeIntervals.twelveH ||
        interval === ExchangeIntervals.threeD
      ok(interval, has === should, () => `forming bar returned: ${has}`)
    }
  })

  it('§4.2 one extra call however many pages', async () => {
    const now = Date.now()
    const { ex, calls } = venue(now)
    await read(ex, ExchangeIntervals.oneH, now - 1000 * HOUR, now)
    ok('pages', calls.history === 5, () => `${calls.history}`)
    ok('recent', calls.recent === 1, () => `${calls.recent}`)
    ok(
      'limits',
      calls.limits.filter((l) => l === 'getFuturesCandles').length === 1,
      () => calls.limits.join(),
    )
  })

  it('§4.2 none when the recent bars cannot reach the window', async () => {
    const now = Date.now()
    for (const [interval, end] of [
      [ExchangeIntervals.oneD, now - 5 * DAY],
      [ExchangeIntervals.oneM, now - 3 * HOUR],
    ] as const) {
      const { ex, calls } = venue(now)
      const width = timeIntervalMap[interval]
      await read(ex, interval, end - 5 * width, end)
      ok(interval, calls.recent === 0, () => `${calls.recent} calls`)
    }
  })

  it('§4.4 a failed recent read is not answered with the short bar', async () => {
    const now = Date.now()
    const { ex } = venue(now)
    ex.client.getFuturesCandles = async () => ({
      code: '40034',
      msg: 'refused',
      data: null,
    })
    const res = await ex.getCandles(
      'BTCUSDT',
      ExchangeIntervals.oneH,
      now - 5 * HOUR,
      now,
    )
    ok('status', res.status === StatusEnum.notok, () => JSON.stringify(res))
  })
})
