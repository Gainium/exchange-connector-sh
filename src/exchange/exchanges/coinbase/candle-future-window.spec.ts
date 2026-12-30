process.env.NODE_ENV = 'testing'

/**
 * Spec 081 — a Coinbase candle window that ends in the future.
 *
 * The real SDK runs here over a fake HTTP client, because the refused call is
 * one the SDK makes: it splits a window wider than 300 bars, and the second
 * part could start in the future.
 *
 * Run: `npm test` (mocha). No network.
 */
import { describe, it, before, after } from 'mocha'
import { ProductAPI } from 'coinbase-advanced-node'
import { ExchangeIntervals, Futures } from '../../types'
import CoinbaseExchange from './index'

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const SIX = 6 * HOUR
/** A Tuesday, inside the 06:00 bar. */
const NOW = Date.UTC(2026, 11, 29, 9, 17, 23, 456)
const OPEN = Date.UTC(2026, 11, 29, 6)

const WIDTH: Record<string, number> = { SIX_HOUR: SIX, ONE_DAY: DAY }

function eq(label: string, actual: unknown, want: unknown) {
  if (JSON.stringify(actual) !== JSON.stringify(want)) {
    throw new Error(
      `${label}: got ${JSON.stringify(actual)} want ${JSON.stringify(want)}`,
    )
  }
}

/** The connector over the real SDK, over a venue that behaves as probed. */
function connector() {
  const calls: { start: number; end: number }[] = []
  const http = {
    get: async (_url: string, { params }: any) => {
      const { start, end, granularity } = params
      calls.push({ start, end })
      if (start * 1000 > Date.now()) {
        throw new Error('start must not be in the future')
      }
      const width = WIDTH[granularity]
      const candles: unknown[] = []
      const last = Math.min(end * 1000, Date.now())
      for (
        let t = Math.ceil((start * 1000) / width) * width;
        t <= last;
        t += width
      ) {
        candles.push({
          start: `${t / 1000}`,
          open: '1',
          high: '1',
          low: '1',
          close: '1',
          volume: '1',
        })
      }
      return { data: { candles } }
    },
  }
  const ex: any = new CoinbaseExchange(Futures.null, '', '')
  ex.checkLimits = async () => undefined
  ex.getClientWithDefaultKeys = () => undefined
  ex.client = { rest: { product: new ProductAPI(http as any, {} as any) } }
  const read = async (
    interval: ExchangeIntervals,
    from?: number,
    to?: number,
  ) => {
    const res = await ex.getCandles('SNX-USD', interval, from, to)
    eq('status', [res.status, res.reason], ['OK', null])
    return res.data.map((c: { time: number }) => c.time) as number[]
  }
  return { read, calls }
}

describe('spec 081 — coinbase candle window that ends in the future', () => {
  const realNow = Date.now
  before(() => {
    Date.now = () => NOW
  })
  after(() => {
    Date.now = realNow
  })

  for (const bars of [299, 300, 301]) {
    it(`§1.1 ${bars} bars up to the open one`, async () => {
      const first = OPEN - (bars - 1) * SIX
      const { read } = connector()
      const times = await read(
        ExchangeIntervals.sixH,
        first - 1,
        OPEN + SIX + 1,
      )
      eq('bars', times.length, bars)
      eq('ends', [times[0], times[bars - 1]], [first, OPEN])
    })
  }

  it('§1.2 a window that ends well past now', async () => {
    const { read } = connector()
    const times = await read(
      ExchangeIntervals.sixH,
      OPEN - 9 * SIX,
      NOW + 900 * SIX,
    )
    eq('bars', [times.length, times[9]], [10, OPEN])
  })

  it('§1.2 the same without a start', async () => {
    const { read } = connector()
    const times = await read(ExchangeIntervals.sixH, undefined, NOW + 900 * SIX)
    eq('bars', [times.length, times[299]], [300, OPEN])
  })

  it('§1.3 a window that starts in the future', async () => {
    const { read, calls } = connector()
    eq('bars', await read(ExchangeIntervals.sixH, NOW + SIX, NOW + 2 * SIX), [])
    eq('venue calls', calls.length, 0)
  })

  it('§1.4 a merged width whose last page starts in the future', async () => {
    // 43 weeks are 301 days: the second page opens on the coming Friday.
    const monday = Date.UTC(2026, 11, 28)
    const { read } = connector()
    const times = await read(ExchangeIntervals.oneW, monday - 42 * 7 * DAY, NOW)
    eq('bars', [times.length, times[42]], [43, monday])
  })

  it('§1.5 a window in the past is sent unchanged', async () => {
    const { read, calls } = connector()
    const to = OPEN - 10 * SIX
    await read(ExchangeIntervals.sixH, to - 5 * SIX, to)
    eq('calls', calls, [{ start: (to - 5 * SIX) / 1000, end: to / 1000 }])
  })
})
