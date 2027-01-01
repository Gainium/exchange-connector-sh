process.env.NODE_ENV = 'testing'

/**
 * Spec 086 — orders refused for the account's order rate. Drives the real
 * `openOrder` on a virtual clock against a fake venue, one order at a time and
 * as a replayed burst, old retry against new. No network.
 *
 * Run: `npm test`.
 */
import { after, before, beforeEach, describe, it } from 'mocha'
import { ok, strictEqual } from 'assert'
import { Logger } from '@nestjs/common'
import { Futures, StatusEnum } from '../../types'
import BybitExchange from './index'

// ── virtual clock, installed and handed back by the hooks (spec 018) ─────────
const real = {
  now: Date.now,
  setTimeout: global.setTimeout,
  random: Math.random,
  log: Logger.log,
}
let clock = 0
let seq = 0
let timers: { at: number; seq: number; run: () => void }[] = []

const later = (ms: number, run: () => void) => {
  timers.push({ at: clock + ms, seq: seq++, run })
}
const wait = (ms: number) => new Promise<void>((r) => later(ms, r))

/** Deterministic `Math.random`, so a run replays exactly. */
const seeded = (seed: number) => () => {
  seed = (seed * 1103515245 + 12345) % 2147483648
  return seed / 2147483648
}

async function finish<T>(work: Promise<T>): Promise<T> {
  let done = false
  const mark = () => (done = true)
  work.then(mark, mark)
  for (let idle = 0; !done;) {
    await new Promise((r) => setImmediate(r))
    if (done) break
    timers.sort((a, b) => a.at - b.at || a.seq - b.seq)
    const next = timers.shift()
    if (!next) {
      if (++idle > 1000) throw new Error('nothing left to wait for')
      continue
    }
    idle = 0
    clock = Math.max(clock, next.at)
    next.run()
  }
  return work
}

const TOO_MANY = { retCode: 10006, retMsg: 'Too many visits!', result: {} }

type Order = Parameters<BybitExchange['openOrder']>[0]
const order = (id: string, rest: Partial<Order> = {}): Order => ({
  symbol: 'BTCUSDT',
  side: 'SELL',
  quantity: 1,
  price: 1,
  newClientOrderId: id,
  type: 'LIMIT',
  ...rest,
})
const CLOSE: Partial<Order> = { type: 'MARKET', reduceOnly: true }

/** An adapter whose order client is `client`; an accepted order reads back. */
function adapter(
  client: object,
  futures = Futures.usdm,
  onLookup?: () => void,
) {
  const ex = new BybitExchange(futures, 'k', 's') as any
  ex.orderClient = client
  ex.client = client
  ex.getBybitOrder = async () => {
    onLookup?.()
    return { status: StatusEnum.ok, data: { result: { list: [{}] } } }
  }
  ex.convertOrder = async () => ({})
  return ex
}

describe('spec 086 — orders refused for the order rate', () => {
  before(() => {
    clock = real.now()
    clock -= clock % 1000
    Date.now = () => clock
    ;(global as any).setTimeout = (run: () => void, ms = 0) => later(ms, run)
    Logger.log = () => undefined
  })
  after(() => {
    Date.now = real.now
    global.setTimeout = real.setTimeout
    Math.random = real.random
    Logger.log = real.log
  })
  beforeEach(() => {
    timers = []
    Math.random = seeded(1)
  })

  describe('one order', () => {
    /** A venue that gives `answers` in turn, then the last one for ever. */
    async function send(o: Order, answers: object[], futures = Futures.usdm) {
      const sends: { at: number; request: any }[] = []
      const ex = adapter(
        {
          submitOrder: async (request: any) => {
            sends.push({ at: clock, request })
            return answers[Math.min(sends.length, answers.length) - 1]
          },
        },
        futures,
      )
      const res = await finish<any>(ex.openOrder(o))
      const gaps = sends.slice(1).map((s, i) => s.at - sends[i].at)
      return { res, sends, gaps, total: gaps.reduce((a, b) => a + b, 0) }
    }
    const OK = { retCode: 0, retMsg: 'OK', result: { orderId: '1' } }

    it('§1.1 a market close comes back after 250 to 299 ms, same id', async () => {
      const r = await send(order('c', CLOSE), [TOO_MANY, TOO_MANY, OK])
      strictEqual(r.res.status, StatusEnum.ok)
      strictEqual(r.sends.length, 3)
      for (const gap of r.gaps) ok(gap >= 250 && gap < 300, `waited ${gap}`)
      for (const s of r.sends) strictEqual(s.request.orderLinkId, 'c')
    })

    it('§1.2 a close gives up no sooner than before', async () => {
      for (let seed = 1; seed <= 20; seed++) {
        Math.random = seeded(seed)
        const r = await send(order('c', CLOSE), [TOO_MANY])
        strictEqual(r.res.status, StatusEnum.notok)
        ok(/Too many visits/.test(r.res.reason), r.res.reason)
        ok(r.total >= 9000 && r.total < 9500, `gave up after ${r.total}`)
      }
    })

    it('§1.3 any other order waits a second and is sent 12 times', async () => {
      const cases: [Order, Futures][] = [
        [order('limit'), Futures.usdm],
        [order('market', { type: 'MARKET' }), Futures.usdm],
        [order('add', { type: 'MARKET', reduceOnly: false }), Futures.usdm],
        [order('tp', { reduceOnly: true }), Futures.usdm],
        [order('spot', CLOSE), Futures.null],
      ]
      for (const [o, futures] of cases) {
        const r = await send(o, [TOO_MANY], futures)
        strictEqual(r.res.status, StatusEnum.notok)
        ok(/Too many visits/.test(r.res.reason), r.res.reason)
        strictEqual(r.sends.length, 12, o.newClientOrderId)
        for (const gap of r.gaps) strictEqual(gap, 1000)
        for (const s of r.sends) {
          strictEqual(s.request.orderLinkId, o.newClientOrderId)
        }
      }
    })

    it('§1.4 a refusal for another reason is handled as before', async () => {
      for (const kind of [CLOSE, {}]) {
        const down = { retCode: 10016, retMsg: 'Server error' }
        const r = await send(order('o', kind), [down])
        strictEqual(r.sends.length, 10)
        for (const gap of r.gaps) strictEqual(gap, 10000)

        const ip = { retCode: 10018, retMsg: 'Exceeded the IP Rate Limit.' }
        strictEqual((await send(order('o', kind), [ip])).sends.length, 1)

        const poor = { retCode: 110007, retMsg: 'not enough balance' }
        const p = await send(order('o', kind), [TOO_MANY, poor])
        strictEqual(p.sends.length, 2)
        strictEqual(p.res.reason, 'not enough balance')
      }
    })

    it('§1.5 a cancel keeps its ten tries a second apart', async () => {
      const at: number[] = []
      const ex = adapter({
        cancelOrder: async () => {
          at.push(clock)
          return TOO_MANY
        },
      })
      const res = await finish<any>(
        ex.cancelOrder({ symbol: 'BTCUSDT', newClientOrderId: 'x' }),
      )
      strictEqual(res.status, StatusEnum.notok)
      strictEqual(at.length, 10)
      strictEqual(at[9] - at[0], 9000)
    })

    it('§1.6 the resend for the other position mode follows the same rule', async () => {
      const mode = {
        retCode: 10001,
        retMsg: 'position idx not match position mode',
      }
      const r = await send(order('c', CLOSE), [mode, TOO_MANY, OK])
      strictEqual(r.res.status, StatusEnum.ok)
      strictEqual(r.sends.map((s) => s.request.positionIdx).join(), '0,1,1')
      ok(r.gaps[1] >= 250 && r.gaps[1] < 300, `waited ${r.gaps[1]}`)
    })

    it('§1.7 the waiting is not counted as venue time', async () => {
      const r = await send(order('o'), [TOO_MANY, TOO_MANY, OK])
      const t = r.res.timeProfile
      strictEqual(t.attempts, 3)
      strictEqual(t.exchangeRequestEndTime - t.exchangeRequestStartTime, 0)
    })
  })

  describe('a burst on one account', () => {
    /** `[ms since the burst began, orders that arrived then]`. */
    const expand = (rows: number[][]) =>
      rows.flatMap(([at, n]) => Array<number>(n).fill(at))
    const CLOSES = expand([
      [0, 1], [6, 7], [7, 2], [137, 1], [138, 6], [153, 6], [157, 1], [271, 3],
      [300, 18], [794, 3], [1171, 8], [1246, 4], [1421, 1], [2312, 1],
      [2372, 2], [6613, 1], [12736, 1],
    ]) // prettier-ignore
    const ENTRIES = expand([
      [669, 1], [1246, 1], [1760, 4], [1761, 4], [2501, 3], [2502, 5],
      [2503, 5], [2504, 5], [2505, 5], [2506, 3], [2551, 2], [2552, 5],
      [2553, 3], [2556, 6], [2557, 3],
    ]) // prettier-ignore

    /** Accepts ten orders a second per account; a client order id only once. */
    function venue(phase: number) {
      const accepted = new Map<string, number>()
      const sends: { id: string; at: number }[] = []
      const second = (at: number) => Math.floor((at + phase) / 1000)
      const submitOrder = async ({ orderLinkId: id }: any) => {
        await wait(40 + Math.random() * 40)
        sends.push({ id, at: clock })
        let answer: object = TOO_MANY
        if (accepted.has(id)) {
          answer = { retCode: 110072, retMsg: 'OrderLinkedID is duplicate' }
        } else if (
          [...accepted.values()].filter((at) => second(at) === second(clock))
            .length < 10
        ) {
          accepted.set(id, clock)
          answer = { retCode: 0, retMsg: 'OK', result: { orderId: id } }
        }
        await wait(40 + Math.random() * 40)
        return answer
      }
      return { submitOrder, accepted, sends }
    }

    async function burst(rule: 'old' | 'new', seed: number, phase: number) {
      Math.random = seeded(seed)
      timers = []
      const v = venue(phase)
      // The balancer hands each new order to the server that had the fewest so
      // far; an order stays on its server for all its tries.
      const servers = new Map<string, number>()
      const lookups: { id: string; at: number }[] = []
      const place = async (o: Order, at: number) => {
        await wait(at)
        const id = o.newClientOrderId
        servers.set(id, servers.size)
        const ex = adapter(v, Futures.usdm, () =>
          lookups.push({ id, at: clock }),
        )
        if (rule === 'old') {
          // every refusal goes straight to the adapter's one-second retry
          ex.submitOrder = (r: any) => v.submitOrder(r)
        }
        const from = clock
        const res = await ex.openOrder(o)
        return {
          placed: res.status === StatusEnum.ok,
          took: v.accepted.get(id) - from,
        }
      }
      const [closes, entries] = await finish(
        Promise.all([
          Promise.all(CLOSES.map((at, i) => place(order(`c${i}`, CLOSE), at))),
          Promise.all(ENTRIES.map((at, i) => place(order(`e${i}`), at))),
        ]),
      )
      /** Most requests one of `n` servers sends within any five seconds. */
      const peak = (n: number) => {
        let most = 0
        for (let server = 0; server < n; server++) {
          const at = [...v.sends, ...lookups]
            .filter((r) => servers.get(r.id) % n === server)
            .map((r) => r.at)
            .sort((a, b) => a - b)
          for (let i = 0, j = 0; i < at.length; i++) {
            while (at[i] - at[j] >= 5000) j++
            most = Math.max(most, i - j + 1)
          }
        }
        return most
      }
      return { closes, entries, peak, ...v }
    }

    async function sweep(rule: 'old' | 'new') {
      const t = { closes: [], entries: [], lost: 0, lostEntries: 0, peak: 0 }
      for (let phase = 0; phase < 1000; phase += 125) {
        for (let seed = 1; seed <= 3; seed++) {
          const b = await burst(rule, seed, phase)
          t.closes.push(...b.closes.filter((c) => c.placed).map((c) => c.took))
          t.entries.push(
            ...b.entries.filter((e) => e.placed).map((e) => e.took),
          )
          t.lost += b.closes.filter((c) => !c.placed).length
          t.lostEntries += b.entries.filter((e) => !e.placed).length
          t.peak = Math.max(t.peak, b.peak(2))
          // every send carries the id it started with, and none follows an
          // accept, so nothing can be placed twice
          for (const s of b.sends) {
            ok(/^[ce]\d+$/.test(s.id), s.id)
            ok(s.at <= (b.accepted.get(s.id) ?? Infinity), `${s.id} resent`)
          }
        }
      }
      const mean = (x: number[]) => x.reduce((a, b) => a + b, 0) / x.length
      return { ...t, close: mean(t.closes), entry: mean(t.entries) }
    }

    it('§1.8 no order is lost and closes land sooner', async () => {
      const old = await sweep('old')
      const now = await sweep('new')
      ok(old.lost > 0, 'the old retry loses closes in this burst')
      strictEqual(now.lost, 0, 'closes out of retries')
      strictEqual(now.lostEntries, 0, 'entries out of retries')
      ok(now.close < old.close - 500, `closes ${old.close} to ${now.close}`)
      ok(now.entry < old.entry + 2000, `entries ${old.entry} to ${now.entry}`)
      // Bybit allows 600 requests in 5 s per IP; the burst is shared by two
      ok(now.peak < 600, `peak ${now.peak}`)
    })
  })
})
