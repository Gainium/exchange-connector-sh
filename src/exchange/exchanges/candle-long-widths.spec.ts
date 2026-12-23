process.env.NODE_ENV = 'testing'

/**
 * Spec 070 — 3-day, monthly and the missing 6-hour candles.
 *
 * Each stub venue knows only the widths the live one serves, refuses the rest,
 * and applies the live page cap and window ends. Every minute of trade has
 * volume 1 and a price that climbs with time, so a bar that is one base bar
 * short, or that spans the wrong month, fails on its values and not only on
 * its timestamp.
 *
 * Run: `npm test` (mocha). No network / auth.
 */
import { describe, it } from 'mocha'
import { Futures, StatusEnum } from '../types'
import BitgetExchange from './bitget'
import BybitExchange from './bybit'
import CoinbaseExchange from './coinbase'
import HyperliquidExchange from './hyperliquid'
import KrakenExchange from './kraken'
import KucoinExchange from './kucoin'
import OKXExchange from './okx'

const MIN = 60 * 1000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
/** A calendar month, as a width. */
const MONTH = -1
const NOW = Date.now()

function ok(label: string, cond: boolean, detail: () => string) {
  if (!cond) {
    throw new Error(`${label}: ${detail()}`)
  }
}

const iso = (t: number) => new Date(t).toISOString()

const openOf = (t: number, width: number) => {
  if (width === MONTH) {
    const d = new Date(t)
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)
  }
  return Math.floor(t / width) * width
}
const endOf = (open: number, width: number) => {
  if (width === MONTH) {
    const d = new Date(open)
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)
  }
  return open + width
}

type Bar = { t: number; o: number; h: number; l: number; c: number; v: number }

/** The bar opening at `t`, traded up to `NOW` when it is still open. */
const bar = (t: number, width: number): Bar => {
  const end = Math.min(endOf(t, width), openOf(NOW, MIN))
  const v = (end - t) / MIN
  return { t, o: t / MIN, l: t / MIN, c: end / MIN, h: end / MIN, v }
}

/** Ascending bars opening in `[start, end]`, none in the future. */
function bars(start: number, end: number, width: number): Bar[] {
  const out: Bar[] = []
  const last = Math.min(end, openOf(NOW, MIN) - 1)
  let t = openOf(start, width)
  if (t < start) {
    t = endOf(t, width)
  }
  for (; t <= last; t = endOf(t, width)) {
    out.push(bar(t, width))
  }
  return out
}

type Made = { ex: any; log: string[] }
const str = (...v: number[]) => v.map(String)

function coinbase(): Made {
  const widths: Record<string, number> = { ONE_DAY: DAY }
  const log: string[] = []
  const ex: any = new CoinbaseExchange(Futures.null, '', '')
  ex.checkLimits = async () => undefined
  ex.getClientWithDefaultKeys = () => undefined
  const getCandles = async (_s: string, p: any) => {
    const width = widths[p.granularity]
    log.push(p.granularity)
    if (!width || (p.end - p.start) * 1000 > 300 * width) {
      throw new Error('venue refused')
    }
    return bars(p.start * 1000, p.end * 1000, width).map((b) => ({
      open: b.o,
      high: b.h,
      low: b.l,
      close: b.c,
      volume: b.v,
      openTimeInMillis: b.t,
    }))
  }
  ex.client = { rest: { product: { getCandles } } }
  return { ex, log }
}

/** Both ends exclusive, newest 300, newest first. */
function okx(futures: Futures): Made {
  const widths: Record<string, number> = { '3Dutc': 3 * DAY, '1Mutc': MONTH }
  const log: string[] = []
  const ex: any = new OKXExchange(futures, '', '', '')
  ex.checkLimits = async () => ex.getEmptyTimeProfile()
  ex.ensureXperpMap = async () => undefined
  const venue = async (p: any) => {
    log.push(p.bar)
    if (!widths[p.bar]) {
      throw new Error(`Parameter bar error ${p.bar}`)
    }
    return bars(+p.before + 1, +p.after - 1, widths[p.bar])
      .slice(-300)
      .reverse()
      .map((b) => str(b.t, b.o, b.h, b.l, b.c, b.v))
  }
  ex.client = { getCandles: venue, getHistoricCandles: venue }
  return { ex, log }
}

/** Both ends inclusive, newest `limit`, newest first. */
function bybit(futures: Futures): Made {
  const widths: Record<string, number> = { D: DAY, M: MONTH }
  const log: string[] = []
  const ex: any = new BybitExchange(futures, '', '', '')
  ex.checkLimits = async () => undefined
  ex.client = {
    getKline: async (p: any) => {
      log.push(p.interval)
      if (!widths[p.interval]) {
        return { retCode: 10001, retMsg: 'Invalid period!' }
      }
      const end = +(p.end ?? NOW)
      const list = bars(+(p.start ?? end - 400 * DAY), end, widths[p.interval])
        .slice(-Math.min(p.limit, 1000))
        .reverse()
        .map((b) => str(b.t, b.o, b.h, b.l, b.c, b.v))
      return { retCode: 0, retMsg: 'OK', result: { list } }
    },
  }
  return { ex, log }
}

function kucoin(futures: Futures): Made {
  // `1month` is left out: it is served, but opens at 16:00 UTC (spec 070 §2.4).
  const spot: Record<string, number> = { '1day': DAY }
  const perp: Record<string, number> = { 1440: DAY, 43200: MONTH }
  const log: string[] = []
  const ex: any = new KucoinExchange(futures, '', '', '')
  ex.checkLimits = async () => undefined
  ex.handleKucoinErrors = () => async (e: Error) =>
    ex.returnBad(ex.getEmptyTimeProfile())(e)
  ex.client = {
    // The end is EXCLUSIVE; newest 1500, newest first.
    getKlines: async (p: any) => {
      log.push(p.type)
      if (!spot[p.type]) {
        return { status: StatusEnum.notok, reason: 'Bad Request' }
      }
      const data = bars(p.startAt * 1000, p.endAt * 1000 - 1, spot[p.type])
        .slice(-1500)
        .reverse()
        .map((b) => str(b.t / 1000, b.o, b.c, b.h, b.l, b.v))
      return { status: StatusEnum.ok, data }
    },
    // Both ends inclusive; oldest 200, ascending.
    getFuturesKlines: async (p: any) => {
      log.push(`${p.granularity}`)
      if (!perp[p.granularity]) {
        return { status: StatusEnum.notok, reason: 'granularity invalid' }
      }
      const data = bars(p.from, p.to, perp[p.granularity])
        .slice(0, 200)
        .map((b) => str(b.t, b.o, b.h, b.l, b.c, b.v))
      return { status: StatusEnum.ok, data }
    },
  }
  return { ex, log }
}

const BITGET: Record<string, number> = {
  '3Dutc': 3 * DAY,
  '1Mutc': MONTH,
  '4h': 4 * HOUR,
}

/**
 * v2 spot and mix, and v3 for the unified inverse line. The recent spot
 * endpoint serves `(start, end]`, the history ones `[start, end)`; the futures
 * lines refuse a span over 90 days. A tokenized stock (`reality`) has 4h only.
 */
function bitget(futures: Futures, reality = false, listed = 0): Made {
  const log: string[] = []
  const ex: any = new BitgetExchange(futures, '', '', '')
  ex.checkLimits = async () => undefined
  ex.isRealitySymbol = async () => reality
  const venue =
    (
      openStart: boolean,
      history: boolean,
      cap: boolean,
      field = 'granularity',
    ) =>
    async (p: any) => {
      log.push(p[field])
      const width = BITGET[p[field]]
      if (!width || (reality && p[field] !== '4h')) {
        throw new Error(`granularity ${p[field]}`)
      }
      const end = +(p.endTime ?? NOW)
      const start = +(p.startTime ?? 0) || end - 1000 * DAY
      if (cap && p.startTime && end - start > 90 * DAY) {
        throw new Error('span')
      }
      const data = bars(
        openStart ? start + 1 : start,
        openStart ? end : end - 1,
        width,
      )
        .filter((b) => b.t >= listed)
        // History never holds the open bar.
        .filter((b) => !history || endOf(b.t, width) <= NOW)
        // The recent spot read holds 100 bars of `3Dutc` (spec 070 §2.5).
        .slice(
          -Math.min(+(p.limit ?? 100), openStart && width > DAY ? 100 : 1000),
        )
        .map((b) => str(b.t, b.o, b.h, b.l, b.c, b.v, b.v, b.v))
      return { code: '00000', msg: 'success', data }
    }
  ex.client = {
    getSpotCandles: venue(true, false, false),
    getSpotHistoricCandles: venue(false, true, false),
    getFuturesCandles: venue(false, false, false),
    getFuturesHistoricCandles: venue(false, true, true),
  }
  ex.orderClient = { getCandlesV3: venue(false, false, true, 'interval') }
  return { ex, log }
}

/** Both ends inclusive, newest 5000 bars of a width and nothing older. */
function hyperliquid(futures: Futures): Made {
  const widths: Record<string, number> = {
    '2h': 2 * HOUR,
    '1d': DAY,
    '3d': 3 * DAY,
  }
  const log: string[] = []
  const ex: any = new HyperliquidExchange(futures, '', '', '')
  ex.checkLimits = async () => undefined
  ex.resolveCoin = async () => 'BTC'
  ex.handleHyperliquidErrors = () => async (e: Error) =>
    ex.returnBad(ex.getEmptyTimeProfile())(e)
  ex.infoClient = {
    candleSnapshot: async (p: any) => {
      log.push(p.interval)
      const width = widths[p.interval]
      if (!width) {
        throw new Error('422 Unprocessable Entity')
      }
      const oldest = openOf(NOW, width) - 4999 * width
      return bars(Math.max(p.startTime, oldest), p.endTime, width).map((b) => ({
        t: b.t,
        o: b.o,
        h: b.h,
        l: b.l,
        c: b.c,
        v: b.v,
      }))
    },
  }
  return { ex, log }
}

/** Both ends inclusive, oldest 2000. `1M` is read as `1m`, as the venue does. */
function krakenFutures(): Made {
  const widths: Record<string, number> = {
    '1m': MIN,
    '1M': MIN,
    '1h': HOUR,
    '4h': 4 * HOUR,
    '1d': DAY,
  }
  const log: string[] = []
  const ex: any = new KrakenExchange(Futures.usdm, '', '')
  ex.toKrakenSymbol = async (s: string) => s
  ex.checkLimits = async () => undefined
  ex.handleKrakenErrors = () => async (e: Error) =>
    ex.returnBad(ex.getEmptyTimeProfile())(e)
  ex.derivativesClient = {
    getCandles: async (p: any) => {
      log.push(p.resolution)
      const width = widths[p.resolution]
      if (!width) {
        throw new Error('Bad Request')
      }
      return {
        candles: bars(p.from * 1000, p.to * 1000, width)
          .slice(0, 2000)
          .map((b) => ({
            time: b.t,
            open: b.o,
            high: b.h,
            low: b.l,
            close: b.c,
            volume: b.v,
          })),
      }
    },
  }
  return { ex, log }
}

/** The newest 721 bars whatever `since` says, up to now. */
function krakenSpot(): Made {
  const log: string[] = []
  const ex: any = new KrakenExchange(Futures.null, '', '')
  ex.toKrakenSymbol = async (s: string) => s
  ex.checkLimits = async () => undefined
  ex.spotClient = {
    getCandles: async (p: any) => {
      log.push(`${p.interval}`)
      const width = p.interval * MIN
      const oldest = openOf(NOW, width) - 720 * width
      const rows = bars(Math.max((p.since ?? 0) * 1000, oldest), NOW, width)
      return {
        error: [],
        result: {
          XXBTZUSD: rows.map((b) => [
            b.t / 1000,
            ...str(b.o, b.h, b.l, b.c, b.c, b.v),
            1,
          ]),
        },
      }
    },
  }
  return { ex, log }
}

/** Every bar equals the one the venue would have built at that width. */
function check(label: string, data: any[], want: Bar[]) {
  const got = [...data].sort((a, b) => a.time - b.time)
  ok(
    `${label} opens`,
    JSON.stringify(got.map((c) => c.time)) ===
      JSON.stringify(want.map((b) => b.t)),
    () =>
      `got ${got.length} [${got.slice(0, 4).map((c) => iso(c.time))}…], want ` +
      `${want.length} [${want.slice(0, 4).map((b) => iso(b.t))}…]`,
  )
  got.forEach((c, i) => {
    const b = want[i]
    ok(
      `${label} ${iso(b.t)}`,
      +c.open === b.o &&
        +c.high === b.h &&
        +c.low === b.l &&
        +c.close === b.c &&
        +c.volume === b.v,
      () => `got ${JSON.stringify(c)}, want ${JSON.stringify(b)}`,
    )
  })
}

const read = async (made: Made, interval: string, from: any, to: any) => {
  const res = await made.ex.getCandles('BTC-USD', interval, from, to)
  ok(
    'status',
    res.status === StatusEnum.ok,
    () => `${res.reason?.message ?? res.reason}`,
  )
  return res.data as any[]
}

const { null: SPOT, usdm: LINEAR, coinm: INVERSE } = Futures
const THREE = 3 * DAY

const CASES: [string, () => Made, string, number, string][] = [
  ['coinbase', coinbase, '3d', THREE, 'ONE_DAY'],
  ['coinbase', coinbase, '1M', MONTH, 'ONE_DAY'],
  ...[SPOT, LINEAR, INVERSE].flatMap(
    (f) =>
      [
        [`okx ${f}`, () => okx(f), '3d', THREE, '3Dutc'],
        [`okx ${f}`, () => okx(f), '1M', MONTH, '1Mutc'],
        [`bybit ${f}`, () => bybit(f), '3d', THREE, 'D'],
        [`bybit ${f}`, () => bybit(f), '1M', MONTH, 'M'],
      ] as [string, () => Made, string, number, string][],
  ),
  ['kucoin spot', () => kucoin(SPOT), '3d', THREE, '1day'],
  ['kucoin spot', () => kucoin(SPOT), '1M', MONTH, '1day'],
  ...[LINEAR, INVERSE].flatMap(
    (f) =>
      [
        [`kucoin ${f}`, () => kucoin(f), '3d', THREE, '1440'],
        [`kucoin ${f}`, () => kucoin(f), '1M', MONTH, '43200'],
        [`bitget ${f}`, () => bitget(f), '3d', THREE, '3Dutc'],
      ] as [string, () => Made, string, number, string][],
  ),
  ['bitget spot', () => bitget(SPOT), '3d', THREE, '3Dutc'],
  ['bitget stock token', () => bitget(SPOT, true), '3d', THREE, '4h'],
  ['bitget stock token', () => bitget(SPOT, true), '1M', MONTH, '4h'],
  ...[SPOT, LINEAR].flatMap(
    (f) =>
      [
        [`hyperliquid ${f}`, () => hyperliquid(f), '6h', 6 * HOUR, '2h'],
        [`hyperliquid ${f}`, () => hyperliquid(f), '3d', THREE, '3d'],
        [`hyperliquid ${f}`, () => hyperliquid(f), '1M', MONTH, '1d'],
      ] as [string, () => Made, string, number, string][],
  ),
  ['kraken futures', krakenFutures, '3m', 3 * MIN, '1m'],
  ['kraken futures', krakenFutures, '2h', 2 * HOUR, '1h'],
  ['kraken futures', krakenFutures, '6h', 6 * HOUR, '1h'],
  ['kraken futures', krakenFutures, '8h', 8 * HOUR, '4h'],
  ['kraken futures', krakenFutures, '3d', THREE, '1d'],
  ['kraken futures', krakenFutures, '1M', MONTH, '1d'],
  ['kraken spot', krakenSpot, '3d', THREE, '1440'],
  ['kraken spot', krakenSpot, '1M', MONTH, '1440'],
]

describe('spec 070 — 3d, 1M and the missing 6h candles', () => {
  for (const [venue, make, interval, width, base] of CASES) {
    // §1.1a–§1.1e, §4.1–§4.3, §4.6
    it(`${venue} ${interval} is read as ${base}, whole bars only`, async () => {
      const span =
        width === MONTH ? 400 * DAY : width === THREE ? 200 * DAY : 30 * width
      // An answered window of the past, and one that ends in the open bar.
      for (const to of [NOW - 45 * DAY - 7 * MIN - 13, NOW]) {
        // Bitget spot answers an unaligned `from` with the bar holding it, at
        // every width (spec 025), so it is asked from a boundary.
        const from = venue.startsWith('bitget')
          ? openOf(to - span, width)
          : to - span
        for (const cast of [(n: number) => n, (n: number) => `${n}`]) {
          const made = make()
          let data = await read(made, interval, cast(from), cast(to))
          // Its last page may run past `to`, at every width (spec 019 §1.6).
          if (venue === 'bitget usdm') {
            data = data.filter((c) => c.time <= to)
          }
          check(venue, data, bars(from, to, width))
          ok(
            'venue width',
            made.log.length > 0 && made.log.every((b) => b === base),
            () => [...new Set(made.log)].join(','),
          )
        }
      }
    })
  }

  // §1.1d — calendar months, across February (leap and not) and a year end.
  for (const [venue, make] of [
    ['coinbase', coinbase],
    ['hyperliquid', () => hyperliquid(LINEAR)],
    ['kraken futures', krakenFutures],
  ] as [string, () => Made][]) {
    it(`${venue} merges calendar months`, async () => {
      const from = Date.UTC(2023, 10, 1)
      const to = Date.UTC(2025, 2, 1)
      const data = await read(make(), '1M', from, to)
      ok('count', data.length === 17, () => `${data.length}`)
      const days = data.map((c) => +c.volume / (24 * 60))
      ok(
        'days per month',
        `${days}` === '30,31,31,29,31,30,31,30,31,31,30,31,30,31,31,28,31',
        () => `${days}`,
      )
    })
  }

  // §1.1c — the shared 3-day grid.
  it('3d opens on 21 December 2026', async () => {
    const t = Date.UTC(2026, 11, 21)
    ok('grid', openOf(t, THREE) === t, () => iso(openOf(t, THREE)))
  })

  // §1.1e — the store asks up to 28 days past the last month's open.
  it('a window ending inside a closed month still returns it whole', async () => {
    const from = Date.UTC(2026, 6, 1) - 1
    const to = Date.UTC(2026, 6, 29) + 1
    for (const make of [coinbase, krakenFutures, () => bitget(SPOT, true)]) {
      const data = await read(make(), '1M', from, to)
      const july = data.find((c) => c.time === Date.UTC(2026, 6, 1))
      ok('july', +july?.volume === 31 * 24 * 60, () => JSON.stringify(july))
    }
  })

  // §1.1f, §4.4
  it('hyperliquid history edge: no 6h bar without its open', async () => {
    const data = await read(
      hyperliquid(LINEAR),
      '6h',
      NOW - 11000 * HOUR,
      NOW - 9000 * HOUR,
    )
    ok('some', data.length > 100, () => `${data.length}`)
    check('edge', data, bars(data[0].time, NOW - 9000 * HOUR, 6 * HOUR))
  })

  it('kraken spot history edge: only months it holds from the 1st', async () => {
    const data = await read(krakenSpot(), '1M', NOW - 1500 * DAY, NOW)
    const oldest = openOf(NOW, DAY) - 720 * DAY
    check('edge', data, bars(oldest, NOW, MONTH))
  })

  // §4.5 — long ranges are walked, not cut at one page.
  for (const [venue, make] of [
    ['bybit', () => bybit(SPOT)],
    ['kucoin spot', () => kucoin(SPOT)],
    ['kucoin futures', () => kucoin(LINEAR)],
    ['kraken futures', krakenFutures],
    ['bitget futures', () => bitget(LINEAR)],
  ] as [string, () => Made][]) {
    it(`${venue} long ranges are complete`, async () => {
      const from = openOf(NOW - 2500 * DAY, THREE)
      check(venue, await read(make(), '3d', from, NOW), bars(from, NOW, THREE))
      if (venue !== 'bitget futures') {
        const first = openOf(from, MONTH)
        check(
          venue,
          await read(make(), '1M', first, NOW),
          bars(first, NOW, MONTH),
        )
      }
    })
  }

  // No window named: the newest bars, not an error or everything.
  it('a merged read without a window is bounded', async () => {
    for (const [make, interval] of [
      [() => hyperliquid(LINEAR), '6h'],
      [krakenFutures, '1M'],
      [() => kucoin(SPOT), '3d'],
      [() => bybit(SPOT), '3d'],
    ] as [() => Made, string][]) {
      const { ex } = make()
      const res = await ex.getCandles('BTC-USD', interval, undefined, undefined)
      ok(
        interval,
        res.status === StatusEnum.ok &&
          res.data.length > 100 &&
          res.data.length <= 200,
        () => `${res.data?.length} ${res.reason}`,
      )
    }
  })

  // §4.7 — history pages never hold the open bar.
  it('bitget spot 3d keeps the open bar on long ranges', async () => {
    for (const days of [280, 299, 320, 354, 356, 400, 900]) {
      const from = openOf(NOW - days * DAY, THREE)
      const data = await read(bitget(SPOT), '3d', from, NOW)
      check(
        `${days}`,
        data.filter((c) => c.time >= from),
        bars(from, NOW, THREE),
      )
    }
  })

  it('bitget spot 3d keeps the open bar of a young pair', async () => {
    const listed = openOf(NOW - 90 * DAY, THREE)
    const data = await read(
      bitget(SPOT, false, listed),
      '3d',
      openOf(NOW - 200 * DAY, THREE),
      NOW,
    )
    check('young', data, bars(listed, NOW, THREE))
  })

  // §4.6
  it('bitget futures takes a just-closed 3d bar from the recent read', async () => {
    const { ex } = bitget(LINEAR)
    const history = ex.client.getFuturesHistoricCandles
    ex.client.getFuturesHistoricCandles = async (p: any) => {
      const res = await history(p)
      res.data = res.data.map((r: string[]) =>
        +r[0] > NOW - 6 * DAY ? [r[0], r[1], r[1], r[1], r[1], '0', '0'] : r,
      )
      return res
    }
    // The window ends at the open of the last closed bar.
    const to = openOf(NOW, THREE) - THREE + 1
    const from = to - 1 - 20 * THREE
    check('closed bar', await read({ ex, log: [] }, '3d', from, to), [
      ...bars(from, to, THREE),
    ])
  })
})
