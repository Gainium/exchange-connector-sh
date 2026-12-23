process.env.NODE_ENV = 'testing'

/**
 * Spec 069 — a candle read returns the width that was asked for.
 *
 * The stub venues serve bars at the width they were REQUESTED at, so a
 * substituted width shows up as wrong spacing. They reject a granularity the
 * live venue rejects. Every 1m of trade has volume 1 and a price that climbs
 * with time, so a merged bar can be checked for open, high, low, close and
 * volume, not only for its timestamp.
 *
 * Run: `npm test` (mocha). No network / auth.
 */
import { describe, it } from 'mocha'
import { Futures, StatusEnum } from '../types'
import BitgetExchange from './bitget'
import BybitExchange from './bybit'
import CoinbaseExchange from './coinbase'
import KucoinExchange from './kucoin'
import OKXExchange from './okx'

const MIN = 60 * 1000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const WEEK_OFFSET = 4 * DAY

const WIDTH: Record<string, number> = {
  '3m': 3 * MIN,
  '4h': 4 * HOUR,
  '6h': 6 * HOUR,
  '8h': 8 * HOUR,
  '12h': 12 * HOUR,
  '1w': 7 * DAY,
}

function ok(label: string, cond: boolean, detail: () => string) {
  if (!cond) {
    throw new Error(`${label}: ${detail()}`)
  }
}

const offsetOf = (width: number) => (width === 7 * DAY ? WEEK_OFFSET : 0)
const floorTo = (t: number, width: number) =>
  Math.floor((t - offsetOf(width)) / width) * width + offsetOf(width)

type Bar = { t: number; o: number; h: number; l: number; c: number; v: number }

/** Price at `t` in whole minutes; a bar opens at its start, closes at its end. */
const bar = (t: number, width: number): Bar => ({
  t,
  o: t / MIN,
  l: t / MIN,
  c: (t + width) / MIN,
  h: (t + width) / MIN,
  v: width / MIN,
})

/** Ascending bars opening in `[start, end]`. */
function bars(start: number, end: number, width: number): Bar[] {
  const out: Bar[] = []
  let t = floorTo(start, width)
  if (t < start) {
    t += width
  }
  for (; t <= end; t += width) {
    out.push(bar(t, width))
  }
  return out
}

type Call = { width: number; start: number; end: number; bar: string }

const COINBASE: Record<string, number> = {
  ONE_MINUTE: MIN,
  FIVE_MINUTE: 5 * MIN,
  FIFTEEN_MINUTE: 15 * MIN,
  THIRTY_MINUTE: 30 * MIN,
  ONE_HOUR: HOUR,
  TWO_HOUR: 2 * HOUR,
  FOUR_HOUR: 4 * HOUR,
  SIX_HOUR: 6 * HOUR,
  ONE_DAY: DAY,
}

function coinbase(skip: (t: number) => boolean = () => false, failAt = -1) {
  const log: Call[] = []
  const ex: any = new CoinbaseExchange(Futures.null, '', '')
  ex.checkLimits = async () => undefined
  ex.getClientWithDefaultKeys = () => undefined
  ex.handleCoinbaseErrors = () => async (e: Error) =>
    ex.returnBad(ex.getEmptyTimeProfile())(e)
  ex.client = {
    rest: {
      product: {
        getCandles: async (_s: string, p: any) => {
          const width = COINBASE[p.granularity]
          if (!width || log.length === failAt) {
            throw new Error('venue refused')
          }
          const end = p.end * 1000
          const start = p.start ? p.start * 1000 : end - 300 * width
          log.push({ width, start, end, bar: p.granularity })
          return bars(start, end, width)
            .filter((b) => !skip(b.t))
            .map((b) => ({
              open: b.o,
              high: b.h,
              low: b.l,
              close: b.c,
              volume: b.v,
              openTimeInMillis: b.t,
            }))
        },
      },
    },
  }
  return { ex, log }
}

const OKX: Record<string, number> = {
  '1m': MIN,
  '3m': 3 * MIN,
  '1H': HOUR,
  '4H': 4 * HOUR,
  '6Hutc': 6 * HOUR,
  '12Hutc': 12 * HOUR,
  '1Dutc': DAY,
  '1Wutc': 7 * DAY,
}

/** Both ends exclusive, newest 300, newest first. */
function okx(futures: Futures = Futures.null) {
  const log: Call[] = []
  const ex: any = new OKXExchange(futures, '', '', '')
  ex.checkLimits = async () => ex.getEmptyTimeProfile()
  ex.ensureXperpMap = async () => undefined
  const venue = async (p: any) => {
    const width = OKX[p.bar]
    if (!width) {
      throw new Error(`Parameter bar error ${p.bar}`)
    }
    const end = p.after ? +p.after - 1 : Date.now()
    const start = p.before ? +p.before + 1 : end - 300 * width
    log.push({ width, start, end, bar: p.bar })
    return bars(start, end, width)
      .slice(-300)
      .reverse()
      .map((b) => [b.t, b.o, b.h, b.l, b.c, b.v].map(String))
  }
  ex.client = { getCandles: venue, getHistoricCandles: venue }
  return { ex, log }
}

const BYBIT: Record<string, number> = {
  '1': MIN,
  '3': 3 * MIN,
  '60': HOUR,
  '240': 4 * HOUR,
  '360': 6 * HOUR,
  '720': 12 * HOUR,
  D: DAY,
  W: 7 * DAY,
}

/** Both ends inclusive, newest `limit`, newest first. */
function bybit(futures: Futures = Futures.null) {
  const log: Call[] = []
  const ex: any = new BybitExchange(futures, '', '', '')
  ex.checkLimits = async () => undefined
  ex.client = {
    getKline: async (p: any) => {
      const width = BYBIT[p.interval]
      if (!width) {
        return { retCode: 10001, retMsg: 'Invalid period!' }
      }
      const end = +(p.end ?? Date.now())
      const start = +(p.start ?? end - p.limit * width)
      log.push({ width, start, end, bar: p.interval })
      const list = bars(start, end, width)
        .slice(-Math.min(p.limit, 1000))
        .reverse()
        .map((b) => [b.t, b.o, b.h, b.l, b.c, b.v].map(String))
      return { retCode: 0, retMsg: 'OK', result: { list } }
    },
  }
  return { ex, log }
}

const KUCOIN_SPOT: Record<string, number> = {
  '3min': 3 * MIN,
  '4hour': 4 * HOUR,
  '6hour': 6 * HOUR,
  '8hour': 8 * HOUR,
  '12hour': 12 * HOUR,
  '1week': 7 * DAY,
}
const KUCOIN_FUTURES = [1, 3, 5, 15, 30, 60, 120, 240, 480, 720, 1440, 10080]

function kucoin(futures: Futures = Futures.null) {
  const log: Call[] = []
  const ex: any = new KucoinExchange(futures, '', '', '')
  ex.checkLimits = async () => undefined
  ex.handleKucoinErrors = () => async (e: Error) =>
    ex.returnBad(ex.getEmptyTimeProfile())(e)
  ex.client = {
    getKlines: async (p: any) => {
      const width = KUCOIN_SPOT[p.type]
      if (!width) {
        return { status: StatusEnum.notok, reason: 'Bad Request' }
      }
      log.push({ width, start: p.startAt, end: p.endAt, bar: p.type })
      const data = bars(p.startAt * 1000, p.endAt * 1000, width)
        .reverse()
        .map((b) => [b.t / 1000, b.o, b.c, b.h, b.l, b.v].map(String))
      return { status: StatusEnum.ok, data }
    },
    // Oldest 200, ascending, both ends inclusive.
    getFuturesKlines: async (p: any) => {
      if (!KUCOIN_FUTURES.includes(p.granularity)) {
        return { status: StatusEnum.notok, reason: 'granularity invalid' }
      }
      const width = p.granularity * MIN
      const end = p.to ?? Date.now()
      const start = p.from ?? end - 200 * width
      log.push({ width, start, end, bar: `${p.granularity}` })
      const data = bars(start, end, width)
        .slice(0, 200)
        .map((b) => [b.t, b.o, b.h, b.l, b.c, b.v].map(String))
      return { status: StatusEnum.ok, data }
    },
  }
  return { ex, log }
}

const BITGET: Record<string, number> = {
  '6Hutc': 6 * HOUR,
  '12Hutc': 12 * HOUR,
}

function bitget(futures: Futures = Futures.null) {
  const log: Call[] = []
  const ex: any = new BitgetExchange(futures, '', '', '')
  ex.checkLimits = async () => undefined
  ex.isRealitySymbol = async () => false
  // The recent spot endpoint serves `(start, end]`; the others `[start, end)`.
  const venue = (recentSpot: boolean) => async (p: any) => {
    const width = BITGET[p.granularity]
    if (!width) {
      throw new Error(`granularity ${p.granularity}`)
    }
    const end = +(p.endTime ?? Date.now())
    const start = +(p.startTime ?? 0) || end - 200 * width
    log.push({ width, start, end, bar: p.granularity })
    const data = bars(
      recentSpot ? start + 1 : start,
      recentSpot ? end : end - 1,
      width,
    )
      .slice(-Math.min(+(p.limit ?? 100), 1000))
      .map((b) => [b.t, b.o, b.h, b.l, b.c, b.v, b.v, b.v].map(String))
    return { code: '00000', msg: 'success', data }
  }
  ex.client = {
    getSpotCandles: venue(true),
    getSpotHistoricCandles: venue(false),
    getFuturesCandles: venue(false),
    getFuturesHistoricCandles: venue(false),
  }
  return { ex, log }
}

type Made = { ex: any; log: Call[] }

/** Full-bar equality with the bars the venue would have built at that width. */
function checkBars(label: string, data: any[], width: number) {
  const sorted = [...data].sort((a, b) => a.time - b.time)
  ok(label, sorted.length > 1, () => `only ${sorted.length} bar(s)`)
  sorted.forEach((c, i) => {
    const want = bar(c.time, width)
    ok(
      label,
      c.time === floorTo(c.time, width),
      () => `bar ${new Date(c.time).toISOString()} is off the grid`,
    )
    ok(
      label,
      i === 0 || c.time - sorted[i - 1].time === width,
      () =>
        `spacing ${(c.time - sorted[i - 1].time) / MIN}m, want ${width / MIN}m`,
    )
    ok(
      label,
      +c.open === want.o &&
        +c.high === want.h &&
        +c.low === want.l &&
        +c.close === want.c &&
        +c.volume === want.v,
      () => `got ${JSON.stringify(c)}, want ${JSON.stringify(want)}`,
    )
  })
}

const T = Date.UTC(2026, 5, 15, 5, 7)

const CASES: [string, () => Made, string, string][] = [
  ['coinbase', () => coinbase(), '3m', 'ONE_MINUTE'],
  ['coinbase', () => coinbase(), '4h', 'FOUR_HOUR'],
  ['coinbase', () => coinbase(), '6h', 'SIX_HOUR'],
  ['coinbase', () => coinbase(), '8h', 'FOUR_HOUR'],
  ['coinbase', () => coinbase(), '12h', 'SIX_HOUR'],
  ['coinbase', () => coinbase(), '1w', 'ONE_DAY'],
  ...[Futures.null, Futures.usdm, Futures.coinm].flatMap(
    (f) =>
      [
        [`okx ${f}`, () => okx(f), '6h', '6Hutc'],
        [`okx ${f}`, () => okx(f), '8h', '4H'],
        [`okx ${f}`, () => okx(f), '12h', '12Hutc'],
        [`bybit ${f}`, () => bybit(f), '6h', '360'],
        [`bybit ${f}`, () => bybit(f), '8h', '240'],
        [`bybit ${f}`, () => bybit(f), '12h', '720'],
      ] as [string, () => Made, string, string][],
  ),
  ['kucoin spot', () => kucoin(), '6h', '6hour'],
  ['kucoin spot', () => kucoin(), '12h', '12hour'],
  ['kucoin futures', () => kucoin(Futures.usdm), '6h', '120'],
  ['kucoin futures', () => kucoin(Futures.usdm), '12h', '720'],
  ['bitget spot', () => bitget(), '6h', '6Hutc'],
  ['bitget spot', () => bitget(), '12h', '12Hutc'],
  ['bitget futures', () => bitget(Futures.usdm), '6h', '6Hutc'],
  ['bitget futures', () => bitget(Futures.usdm), '12h', '12Hutc'],
]

describe('spec 069 — candle widths match the request', () => {
  for (const [venue, make, interval, base] of CASES) {
    // §1.1a / §1.1b / §1.1c / §4.1
    it(`${venue} ${interval} is ${interval} bars, read as ${base}`, async () => {
      const width = WIDTH[interval]
      // Neither end on a bucket boundary, both runtime types of the window.
      // Bitget's spot read answers an unaligned `from` with the bar containing
      // it, at every width (spec 025), so it is asked from a boundary.
      const off = T - 20 * width - 17 * 1000
      const from = venue === 'bitget spot' ? floorTo(off, width) : off
      for (const cast of [(n: number) => n, (n: number) => `${n}`] as any[]) {
        const { ex, log } = make()
        const res = await ex.getCandles(
          'BTC-USDT',
          interval,
          cast(from),
          cast(T),
        )
        ok(
          'status',
          res.status === StatusEnum.ok,
          () => `${res.reason?.message ?? res.reason}`,
        )
        checkBars(`${venue} ${interval}`, res.data, width)
        const times = res.data.map((c: any) => c.time)
        ok(
          'window',
          res.data.length === bars(from, T, width).length &&
            Math.min(...times) >= from &&
            Math.max(...times) <= T,
          () => `${res.data.length} bars for ${bars(from, T, width).length}`,
        )
        ok(
          'venue granularity',
          log.every((c) => c.bar === base),
          () => [...new Set(log.map((c) => c.bar))].join(','),
        )
      }
    })
  }

  // §1.1d
  const UNKNOWN: [string, () => Made][] = [
    ['coinbase', () => coinbase()],
    ['okx', () => okx()],
    ['bybit', () => bybit()],
    ['kucoin spot', () => kucoin()],
    ['kucoin futures', () => kucoin(Futures.usdm)],
    ['bitget spot', () => bitget()],
    ['bitget futures', () => bitget(Futures.usdm)],
  ]
  for (const [venue, make] of UNKNOWN) {
    it(`${venue} answers an unknown interval with an error`, async () => {
      for (const interval of ['7h', '5d', undefined, 'constructor']) {
        const { ex, log } = make()
        const res = await ex.getCandles('BTC-USDT', interval, T - DAY, T)
        ok(
          `${interval}`,
          res.status === StatusEnum.notok &&
            /does not support/.test(`${res.reason?.message ?? res.reason}`),
          () => `${res.status} ${res.data?.length} ${res.reason}`,
        )
        ok('no venue call', log.length === 0, () => `${log.length} call(s)`)
      }
    })
  }

  // §1.1b — Coinbase omits a bar with no trades.
  it('coinbase keeps a merged bar whose first base bar is quiet', async () => {
    const quiet = floorTo(T - 5 * WIDTH['3m'], WIDTH['3m'])
    const { ex } = coinbase((t) => t === quiet)
    const res = await ex.getCandles('BTC-USDT', '3m', quiet, T)
    ok(
      'first bar',
      res.data[0].time === quiet && +res.data[0].volume === 2,
      () => JSON.stringify(res.data[0]),
    )
  })

  // §4.2
  it('a failed page fails the read', async () => {
    const { ex, log } = coinbase(undefined, 1)
    const res = await ex.getCandles('BTC-USDT', '3m', T - 250 * 3 * MIN, T)
    ok('one page served', log.length === 1, () => `${log.length}`)
    ok('notok', res.status === StatusEnum.notok, () => `${res.data?.length}`)
  })

  // §4.3
  it('coinbase bounds a merged range to its oldest bars', async () => {
    const width = WIDTH['8h']
    const from = floorTo(T, width) - 900 * width
    const { ex, log } = coinbase()
    const res = await ex.getCandles('BTC-USDT', '8h', from, T)
    ok('oldest', res.data[0].time === from, () => `${res.data[0].time}`)
    ok('count', res.data.length === 301, () => `${res.data.length}`)
    ok('calls', log.length <= 4, () => `${log.length}`)
  })

  it('okx bounds a merged range to its newest bars', async () => {
    const width = WIDTH['8h']
    const { ex } = okx()
    const res = await ex.getCandles('BTC-USDT', '8h', T - 900 * width, T)
    ok('count', res.data.length === 300, () => `${res.data.length}`)
    checkBars('okx newest', res.data, width)
    ok(
      'newest',
      Math.max(...res.data.map((c: any) => c.time)) === floorTo(T, width),
      () => 'does not reach `to`',
    )
  })

  it('bybit bounds a merged read by its count', async () => {
    const width = WIDTH['8h']
    const { ex } = bybit()
    const counted = await ex.getCandles('BTCUSDT', '8h', T - 90 * width, T, 7)
    ok('count', counted.data.length === 7, () => `${counted.data.length}`)
    const bare = await ex.getCandles('BTCUSDT', '8h')
    ok('no range', bare.data.length === 200, () => `${bare.data.length}`)
  })

  it('kucoin futures reads the count when no range is named', async () => {
    const { ex } = kucoin(Futures.usdm)
    const res = await ex.getCandles('XBTUSDTM', '6h', undefined, undefined, 9)
    ok('count', res.data.length === 9, () => `${res.data.length}`)
  })

  // §4.4 — `history-candles` serves unfinished rollups for the latest day.
  it('bitget futures takes the latest 6h and 12h bars from the recent read', async () => {
    const now = Date.now()
    for (const interval of ['6h', '12h']) {
      const width = WIDTH[interval]
      const { ex, log } = bitget(Futures.usdm)
      const historic = ex.client.getFuturesHistoricCandles
      ex.client.getFuturesHistoricCandles = async (p: any) => {
        const res = await historic(p)
        res.data = res.data.map((r: string[]) =>
          +r[0] > now - DAY ? [r[0], r[1], r[1], r[1], r[1], '0', '0'] : r,
        )
        return res
      }
      const from = floorTo(now, width) - 60 * width
      const res = await ex.getCandles('BTCUSDT', interval, from, now)
      checkBars(`latest ${interval}`, res.data, width)
      const times = res.data.map((c: any) => c.time)
      ok(
        'window',
        Math.min(...times) === from && Math.max(...times) <= now,
        () => `${new Date(Math.min(...times))} ${new Date(Math.max(...times))}`,
      )
      // A window that ended long ago needs no second read.
      log.length = 0
      await ex.getCandles('BTCUSDT', interval, T - 5 * width, T)
      ok('past window', log.length === 1, () => `${log.length} calls`)
    }
  })

  // §1.1e
  it('coinbase native request unchanged', async () => {
    const { ex, log } = coinbase()
    await ex.getCandles('BTC-USDT', '1h', T - 900 * HOUR, T)
    ok(
      'bounds',
      log.length === 1 &&
        log[0].start === T - 900 * HOUR &&
        log[0].end === T - 600 * HOUR,
      () => JSON.stringify(log),
    )
  })
})
