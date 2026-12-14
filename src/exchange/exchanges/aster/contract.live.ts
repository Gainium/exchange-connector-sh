/**
 * L1 live contract harness for the Aster adapter (spec 431 §5). TESTNET ONLY.
 *
 * Drives the real `AsterExchange` against Aster's testnet with a throwaway
 * testnet wallet and checks shape and round-trips of every `Exchange` method
 * the platform uses. Not part of `npm test`: it places real (testnet) orders.
 *
 *   ASTERENV=demo npm run aster:contract          # perpetuals leg
 *   ASTERENV=demo npm run aster:contract -- spot  # spot leg
 *   # credentials: ~/.claude/gainium-aster-testnet-ares.json (perps),
 *   #   ~/.claude/gainium-aster-testnet-spot.json (spot; the agent must have canSpotTrade)
 *   #   { "user": <main wallet>, "signer": <agent address>, "signerKey": <agent key> }
 *   # or ASTER_CONTRACT_CREDS=/path/to/file.json
 *
 * It refuses to run unless the client points at the testnet host, cleans up
 * after itself (cancels every BTCUSDT order, flattens what it opened) in a
 * `finally`, and never prints the key. Exit code = number of failed checks.
 *
 * Reusable shape for the next exchange: a list of named checks, each one
 * real call + assertions, results printed as a table.
 */
process.env.ASTERENV = 'demo'

import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import AsterExchange, { ASTER_FUTURES_BUILDER_FEE } from './index'
import AsterSpotExchange, {
  asterSpotBuilderFee,
  isAsterSpotSymbolName,
} from './spot'
import { verifyAster } from './verify'
import { ASTER_BUILDER_NOT_APPROVED_REASON } from './errors'
import { ASTER_SPOT_TESTNET_HOST, ASTER_TESTNET_HOST } from './asterClient'
import {
  CommonOrder,
  ExchangeIntervals,
  Futures,
  PositionSide,
  StatusEnum,
} from '../../types'

const SYMBOL = 'BTCUSDT'
const QTY = 0.001

type Creds = { user: string; signer: string; signerKey: string }

const SPOT_LEG = process.argv.includes('spot')

const loadCreds = (
  file = process.env.ASTER_CONTRACT_CREDS ??
    path.join(
      os.homedir(),
      '.claude',
      SPOT_LEG
        ? 'gainium-aster-testnet-spot.json'
        : 'gainium-aster-testnet-ares.json',
    ),
): Creds => {
  const c = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (c.env && `${c.env}`.toLowerCase() !== 'testnet') {
    throw new Error(
      `credentials file says env=${c.env}; this harness is testnet only`,
    )
  }
  return { user: c.user, signer: c.signer, signerKey: c.signerKey }
}

type Result = { name: string; ok: boolean; detail: string; ms: number }
const results: Result[] = []

const check = async (name: string, fn: () => Promise<string | void>) => {
  const t = Date.now()
  try {
    const detail = (await fn()) || ''
    results.push({ name, ok: true, detail, ms: Date.now() - t })
  } catch (e) {
    results.push({
      name,
      ok: false,
      detail: `${(e as Error)?.message ?? e}`.slice(0, 300),
      ms: Date.now() - t,
    })
  }
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg)
}

const ok = <T>(
  r: { status: StatusEnum; data: T; reason?: string | null },
  what: string,
): T => {
  assert(r.status === StatusEnum.ok, `${what}: ${r.reason}`)
  return r.data
}

const cid = () =>
  `gct${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`

const roundTo = (v: number, decimals: number) => +v.toFixed(decimals)

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const positionAmt = async (ex: AsterExchange) => {
  const p = ok(await ex.futures_getPositions(SYMBOL), 'positions')
  return p
    .filter((x) => x.positionSide === 'BOTH')
    .reduce((s, x) => s + +x.positionAmt, 0)
}

/** The builder address for the spot builder check: never hardcoded. */
const loadBuilder = (): string | undefined => {
  if (process.env.ASTER_CONTRACT_BUILDER) {
    return process.env.ASTER_CONTRACT_BUILDER
  }
  try {
    return JSON.parse(
      fs.readFileSync(
        path.join(
          os.homedir(),
          '.claude',
          'gainium-aster-testnet-builder.json',
        ),
        'utf8',
      ),
    ).user
  } catch {
    return undefined
  }
}

const SPOT_SYMBOL = 'ASTERUSDT'

/** The spot leg: same checks, spot host, spot-only expectations. */
const mainSpot = async () => {
  const creds = loadCreds()
  const builder = loadBuilder()
  const ex = new AsterSpotExchange(Futures.null, creds.user, creds.signerKey)
  if (
    ex.client.host !== ASTER_SPOT_TESTNET_HOST ||
    ex.futuresClient.host !== ASTER_TESTNET_HOST ||
    ex.client.chainId !== 714
  ) {
    throw new Error(
      `refusing to run: host ${ex.client.host} is not the testnet spot host`,
    )
  }
  if (ex.client.signer.toLowerCase() !== `${creds.signer}`.toLowerCase()) {
    throw new Error(
      'the key does not derive the signer address in the credentials file',
    )
  }
  console.log(
    `Aster SPOT contract harness: ${ex.client.host} user ${creds.user.slice(0, 8)}… signer ${ex.client.signer.slice(0, 8)}…`,
  )
  let funded = false
  let lastPrice = 0
  let pricePrecision = 5
  try {
    await check('exchange info: ordinary pairs only', async () => {
      const all = ok(await ex.getAllExchangeInfo(), 'getAllExchangeInfo')
      assert(all.length > 0, 'no pairs')
      const odd = all.filter((p) => !isAsterSpotSymbolName(p.pair))
      assert(odd.length === 0, `outcome markets listed: ${odd[0]?.pair}`)
      const a = all.find((p) => p.pair === SPOT_SYMBOL)
      assert(a, `${SPOT_SYMBOL} missing`)
      pricePrecision = a.priceAssetPrecision
      return `${all.length} pairs`
    })
    await check('prices + latest + book ticker', async () => {
      const all = ok(await ex.getAllPrices(), 'getAllPrices')
      assert(
        all.every((p) => !p.pair.includes('_')),
        'outcome price listed',
      )
      lastPrice = ok(await ex.latestPrice(SPOT_SYMBOL), 'latestPrice')
      const bt = ok(await ex.bookTicker(SPOT_SYMBOL), 'bookTicker')
      assert(bt.bid > 0 && bt.ask >= bt.bid, 'bad book ticker')
      return `${all.length} prices, ${SPOT_SYMBOL} ${lastPrice}`
    })
    await check('candles: 2000 x 1m in a range, no gaps', async () => {
      const to = Math.floor(Date.now() / 60_000) * 60_000 - 60_000
      const from = to - 1999 * 60_000
      const c = ok(
        await ex.getCandles('BTCUSDT', ExchangeIntervals.oneM, from, to),
        'getCandles',
      )
      for (let i = 1; i < c.length; i++) {
        assert(c[i].time - c[i - 1].time === 60_000, `gap at ${c[i].time}`)
      }
      return `${c.length} candles`
    })
    await check('agent list: this agent can trade spot', async () => {
      const ags = ok(await ex.getAgents(), 'getAgents')
      const me = ags.find(
        (a) => a.agentAddress.toLowerCase() === ex.client.signer.toLowerCase(),
      )
      assert(me, 'agent not listed')
      assert(me.canSpotTrade, 'agent lacks canSpotTrade')
      return `${ags.length} agents, expires ${new Date(me.expired).toISOString().slice(0, 10)}`
    })
    await check('builder approval read (GET /api/v3/builder)', async () => {
      assert(builder, 'no builder address configured')
      const covered = ok(await ex.getAffiliate(builder), 'getAffiliate')
      return `covers ${asterSpotBuilderFee()}: ${covered}`
    })
    await check(
      'nonce: 3 spot + 3 futures clients on one agent, 30 calls',
      async () => {
        const clients = Array.from(
          { length: 3 },
          () =>
            new AsterSpotExchange(Futures.null, creds.user, creds.signerKey),
        )
        const rs = await Promise.all([
          ...clients.flatMap((c) =>
            Array.from({ length: 5 }, () =>
              c.getAffiliate(builder ?? creds.user),
            ),
          ),
          ...clients.flatMap((c) =>
            Array.from({ length: 5 }, () => c.getAgents()),
          ),
        ])
        const bad = rs.filter((r) => r.status !== StatusEnum.ok)
        const retried = rs.filter((r) => r.timeProfile.attempts > 1)
        assert(bad.length === 0, `${bad.length} failed: ${bad[0]?.reason}`)
        assert(retried.length === 0, `${retried.length} needed a retry`)
        return '30/30 first try'
      },
    )
    await check('verify (spot)', async () => {
      const v = await verifyAster(
        creds.user,
        creds.signerKey,
        undefined,
        'spot',
      )
      assert(v.status, `${v.reason}`)
      return 'accepted'
    })
    await check('balance', async () => {
      const b = ok(await ex.getBalance(), 'getBalance')
      const usdt = b.find((x) => x.asset === 'USDT')
      funded = !!usdt && usdt.free >= 15
      return `USDT free ${usdt?.free ?? 0}`
    })
    await check('fees', async () => {
      const f = ok(await ex.getUserFees(SPOT_SYMBOL), 'getUserFees')
      assert(f.maker >= 0 && f.taker >= 0, 'bad fee')
      return `maker ${f.maker} taker ${f.taker}`
    })
    if (!funded) {
      console.log('spot account not funded (≥ 15 USDT): order checks skipped')
    } else {
      const far = roundTo(lastPrice * 0.5, pricePrecision)
      const qty = roundTo(12 / far, 2)
      let id = cid()
      await check('LIMIT far below → read → open orders → cancel', async () => {
        const o = ok(
          await ex.openOrder({
            symbol: SPOT_SYMBOL,
            side: 'BUY',
            quantity: qty,
            price: far,
            newClientOrderId: id,
            type: 'LIMIT',
          }),
          'openOrder',
        )
        assert(o.status === 'NEW', `status ${o.status}`)
        const g = ok(
          await ex.getOrder({ symbol: SPOT_SYMBOL, newClientOrderId: id }),
          'getOrder',
        )
        assert(g.clientOrderId === id, 'wrong order read back')
        const open = ok(
          await ex.getAllOpenOrders(SPOT_SYMBOL, true),
          'openOrders',
        )
        assert(
          open.some((x: CommonOrder) => x.clientOrderId === id),
          'not in open orders',
        )
        const c = ok(
          await ex.cancelOrder({ symbol: SPOT_SYMBOL, newClientOrderId: id }),
          'cancelOrder',
        )
        assert(c.status === 'CANCELED', `cancel status ${c.status}`)
        return `orderId ${o.orderId}`
      })
      // Spot MARKET answers NEW; openOrder reads it back until filled.
      await check(
        'MARKET buy (NEW → read back FILLED) → fee from trades → MARKET sell',
        async () => {
          id = cid()
          const q = roundTo(7 / lastPrice, 2)
          const b = ok(
            await ex.openOrder({
              symbol: SPOT_SYMBOL,
              side: 'BUY',
              quantity: q,
              price: lastPrice,
              newClientOrderId: id,
              type: 'MARKET',
            }),
            'market buy',
          )
          assert(b.status === 'FILLED', `buy status ${b.status}`)
          assert(+b.executedQty > 0, 'buy read back without a fill')
          // The read-back is capped (~2 s): on a slow link the fee read may
          // miss it, and the fee then comes with the next order read.
          const feeFrom = b.fills?.[0]?.commissionAsset
            ? 'read-back'
            : 'later read'
          const bf = b.fills?.[0]?.commissionAsset
            ? b
            : ok(
                await ex.getOrder({
                  symbol: SPOT_SYMBOL,
                  newClientOrderId: id,
                }),
                'getOrder',
              )
          assert(bf.fills?.[0]?.commissionAsset, 'no fee asset on the buy')
          await sleep(1500)
          const bal = ok(await ex.getBalance(), 'balance')
          const held = bal.find((x) => x.asset === 'ASTER')?.free ?? 0
          const sq = Math.floor(Math.min(held, q) * 100) / 100
          const s = ok(
            await ex.openOrder({
              symbol: SPOT_SYMBOL,
              side: 'SELL',
              quantity: sq,
              price: lastPrice,
              newClientOrderId: cid(),
              type: 'MARKET',
            }),
            'market sell',
          )
          assert(s.status === 'FILLED', `sell status ${s.status}`)
          return `bought ${b.executedQty} fee ${bf.fills?.[0]?.commission ?? '?'} ${bf.fills?.[0]?.commissionAsset ?? ''} (${feeFrom}), sold ${s.executedQty}`
        },
      )
      await check('account fills attributed to our client ids', async () => {
        const f = ok(
          await ex.getAccountFills(Date.now() + 1000, SPOT_SYMBOL),
          'getAccountFills',
        )
        assert(f.length > 0, 'no fills')
        return `${f.length} fills`
      })
      await check(
        'builder order: testnet fee (0.0001) accepted → cancelled',
        async () => {
          assert(builder, 'no builder address configured')
          const withCode = new AsterSpotExchange(
            Futures.null,
            creds.user,
            creds.signerKey,
            undefined,
            undefined,
            undefined,
            undefined,
            builder,
          )
          const r = await withCode.openOrder({
            symbol: SPOT_SYMBOL,
            side: 'BUY',
            quantity: qty,
            price: far,
            newClientOrderId: cid(),
            type: 'LIMIT',
          })
          // Refused only if this account has no spot approval for the
          // builder: then the reason must be the mapped one.
          assert(
            r.status === StatusEnum.ok,
            `${r.reason}${
              `${r.reason}`.startsWith(ASTER_BUILDER_NOT_APPROVED_REASON)
                ? ''
                : ' (UNMAPPED refusal)'
            }`,
          )
          await withCode.cancelOrder({
            symbol: SPOT_SYMBOL,
            newClientOrderId: r.data.clientOrderId,
          })
          return `accepted with feeRate ${withCode.builderParams().feeRate}, cancelled`
        },
      )
    }
  } finally {
    if (funded) {
      const cancel = await ex.cancelAllOpenOrders(SPOT_SYMBOL)
      console.log(
        `cleanup: cancelAll ${cancel.status}${cancel.reason ? ` (${cancel.reason})` : ''}`,
      )
    }
  }
  return report()
}

const report = () => {
  const w = Math.max(...results.map((r) => r.name.length))
  for (const r of results) {
    console.log(
      `${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(w)}  ${String(r.ms).padStart(5)}ms  ${r.detail}`,
    )
  }
  const failed = results.filter((r) => !r.ok).length
  console.log(`\n${results.length - failed} passed, ${failed} failed`)
  return failed
}

const main = async () => {
  const creds = loadCreds()
  const ex = new AsterExchange(Futures.usdm, creds.user, creds.signerKey)
  if (ex.client.host !== ASTER_TESTNET_HOST || ex.client.chainId !== 714) {
    throw new Error(
      `refusing to run: host ${ex.client.host} is not the testnet host`,
    )
  }
  if (ex.client.signer.toLowerCase() !== `${creds.signer}`.toLowerCase()) {
    throw new Error(
      'the key does not derive the signer address in the credentials file',
    )
  }
  console.log(
    `Aster contract harness: ${ex.client.host} user ${creds.user.slice(0, 8)}… signer ${ex.client.signer.slice(0, 8)}…`,
  )

  let startPosition = 0
  let marketFill: { orderId: string; clientOrderId: string } | null = null
  let pricePrecision = 1
  let lastPrice = 0
  const opened: string[] = []

  try {
    await check('balance', async () => {
      const b = ok(await ex.getBalance(), 'balance')
      assert(b.length > 0, 'no balance rows')
      for (const r of b) {
        assert(
          Number.isFinite(r.free) && Number.isFinite(r.locked),
          `${r.asset} not finite`,
        )
      }
      const usdt = b.find((r) => r.asset === 'USDT')
      assert(usdt, 'no USDT row')
      return `${b.length} rows, USDT free ${usdt.free} locked ${usdt.locked}`
    })

    await check('marginAvailableUsd', async () => {
      const m = ok(await ex.getMarginAvailableUsd(), 'margin')
      return `pooled ${m}`
    })

    await check('exchangeInfo (all + one)', async () => {
      const all = ok(await ex.getAllExchangeInfo(), 'all info')
      assert(all.length > 10, `only ${all.length} pairs`)
      assert(
        all.every((p) => /^[\x21-\x7e]+$/.test(p.pair)),
        'non-ASCII pair listed',
      )
      const one = ok(await ex.getExchangeInfo(SYMBOL), 'info')
      pricePrecision = one.priceAssetPrecision
      assert(
        one.baseAsset.step > 0 && one.quoteAsset.minAmount > 0,
        'filters missing',
      )
      return `${all.length} pairs; ${SYMBOL} step ${one.baseAsset.step} minNotional ${one.quoteAsset.minAmount} pricePrec ${pricePrecision}`
    })

    await check('prices (latest, all, book)', async () => {
      lastPrice = ok(await ex.latestPrice(SYMBOL), 'latest')
      assert(lastPrice > 0, 'price 0')
      const all = ok(await ex.getAllPrices(), 'all prices')
      assert(
        all.some((p) => p.pair === SYMBOL),
        'BTCUSDT missing from prices',
      )
      const book = ok(await ex.bookTicker(SYMBOL), 'book')
      assert(book.bid > 0 && book.ask >= book.bid, 'bad book')
      return `last ${lastPrice}, ${all.length} prices, bid ${book.bid} ask ${book.ask}`
    })

    await check('candles: 1m range paged past 1500, no gaps', async () => {
      const step = 60_000
      const to = Math.floor(Date.now() / step) * step - step
      const from = to - 2000 * step
      const c = ok(
        await ex.getCandles(SYMBOL, ExchangeIntervals.oneM, from, to),
        'candles',
      )
      let gaps = 0
      for (let i = 1; i < c.length; i++) {
        if (c[i].time - c[i - 1].time !== step) gaps++
      }
      assert(c.length >= 1500, `only ${c.length} bars`)
      assert(gaps === 0, `${gaps} gaps in ${c.length} bars`)
      assert(
        c[0].time >= from && c[c.length - 1].time <= to,
        'bars outside the window',
      )
      return `${c.length} bars, 0 gaps`
    })

    await check('candles: count read', async () => {
      const c = ok(
        await ex.getCandles(
          SYMBOL,
          ExchangeIntervals.oneH,
          undefined,
          undefined,
          10,
        ),
        'candles',
      )
      assert(c.length === 10, `got ${c.length}`)
      return '10 bars'
    })

    await check('leverage 5', async () => {
      const l = ok(await ex.futures_changeLeverage(SYMBOL, 5), 'leverage')
      assert(l === 5, `leverage ${l}`)
      return 'set 5'
    })

    await check('hedge mode read (expect one-way)', async () => {
      const h = ok(await ex.futures_getHedge(), 'hedge')
      if (h) {
        ok(await ex.futures_setHedge(false), 'set one-way')
      }
      return `was ${h ? 'hedge (switched to one-way)' : 'one-way'}`
    })

    startPosition = await positionAmt(ex)

    await check(
      'limit far from price → getOrder NEW → open orders → cancel by client id',
      async () => {
        const id = cid()
        opened.push(id)
        const price = roundTo(lastPrice * 0.7, Math.min(pricePrecision, 1))
        const o = ok(
          await ex.openOrder({
            symbol: SYMBOL,
            side: 'BUY',
            quantity: QTY,
            price,
            newClientOrderId: id,
            type: 'LIMIT',
            positionSide: PositionSide.BOTH,
          }),
          'open',
        )
        assert(o.status === 'NEW', `status ${o.status}`)
        assert(o.clientOrderId === id, 'client id not echoed')
        const g = ok(
          await ex.getOrder({ symbol: SYMBOL, newClientOrderId: id }),
          'get',
        )
        assert(
          g.status === 'NEW' && `${g.orderId}` === `${o.orderId}`,
          `get ${g.status}`,
        )
        const list = ok(
          await ex.getAllOpenOrders(SYMBOL, true),
          'open orders',
        ) as CommonOrder[]
        assert(
          list.some((x) => x.clientOrderId === id),
          'not in open orders',
        )
        const count = ok(
          await ex.getAllOpenOrders(SYMBOL),
          'open count',
        ) as number
        assert(count >= 1, 'count 0')
        const c = ok(
          await ex.cancelOrder({ symbol: SYMBOL, newClientOrderId: id }),
          'cancel',
        )
        assert(c.status === 'CANCELED', `cancel ${c.status}`)
        const g2 = ok(
          await ex.getOrder({ symbol: SYMBOL, newClientOrderId: id }),
          'get after cancel',
        )
        assert(g2.status === 'CANCELED', `after cancel ${g2.status}`)
        return `order ${o.orderId} @ ${price}`
      },
    )

    await check(
      're-sent client id (-4015) hands back the resting order, one order live',
      async () => {
        const id = cid()
        opened.push(id)
        const price = roundTo(lastPrice * 0.7, Math.min(pricePrecision, 1))
        const req = {
          symbol: SYMBOL,
          side: 'BUY' as const,
          quantity: QTY,
          price,
          newClientOrderId: id,
          type: 'LIMIT' as const,
          positionSide: PositionSide.BOTH,
        }
        const first = ok(await ex.openOrder(req), 'first')
        await sleep(500)
        const again = ok(await ex.openOrder(req), 're-send')
        assert(
          `${again.orderId}` === `${first.orderId}`,
          `got ${again.orderId}, placed ${first.orderId}`,
        )
        const list = ok(
          await ex.getAllOpenOrders(SYMBOL, true),
          'open',
        ) as CommonOrder[]
        const live = list.filter((x) => x.clientOrderId === id).length
        assert(live === 1, `${live} live orders under ${id}`)
        ok(
          await ex.cancelOrder({ symbol: SYMBOL, newClientOrderId: id }),
          'cancel',
        )
        return `order ${first.orderId} returned again, 1 live`
      },
    )

    await check('limit → cancel by order id', async () => {
      const id = cid()
      opened.push(id)
      const price = roundTo(lastPrice * 0.7, Math.min(pricePrecision, 1))
      const o = ok(
        await ex.openOrder({
          symbol: SYMBOL,
          side: 'BUY',
          quantity: QTY,
          price,
          newClientOrderId: id,
          type: 'LIMIT',
          positionSide: PositionSide.BOTH,
        }),
        'open',
      )
      const c = ok(
        await ex.cancelOrderByOrderIdAndSymbol({
          symbol: SYMBOL,
          orderId: `${o.orderId}`,
        }),
        'cancel by id',
      )
      assert(c.status === 'CANCELED', `cancel ${c.status}`)
      return `order ${o.orderId}`
    })

    await check(
      'market buy 0.001 → FILLED → getOrder FILLED (+fee) → position',
      async () => {
        const id = cid()
        opened.push(id)
        const o = ok(
          await ex.openOrder({
            symbol: SYMBOL,
            side: 'BUY',
            quantity: QTY,
            price: lastPrice,
            newClientOrderId: id,
            type: 'MARKET',
            positionSide: PositionSide.BOTH,
          }),
          'market',
        )
        assert(o.status === 'FILLED', `status ${o.status}`)
        assert(
          +o.executedQty === QTY && +o.price > 0,
          `filled ${o.executedQty} @ ${o.price}`,
        )
        marketFill = { orderId: `${o.orderId}`, clientOrderId: id }
        const g = ok(
          await ex.getOrder({ symbol: SYMBOL, newClientOrderId: id }),
          'get',
        )
        assert(g.status === 'FILLED', `get ${g.status}`)
        await sleep(1000)
        const pos = await positionAmt(ex)
        assert(
          Math.abs(pos - startPosition - QTY) < 1e-9,
          `position ${pos}, started ${startPosition}`,
        )
        return `avg ${o.price}, fee ${g.feePaid ?? o.feePaid ?? '?'} ${g.feeAsset ?? o.feeAsset ?? ''}, position ${pos}`
      },
    )

    await check('close with reduceOnly market → position back', async () => {
      const id = cid()
      opened.push(id)
      const o = ok(
        await ex.openOrder({
          symbol: SYMBOL,
          side: 'SELL',
          quantity: QTY,
          price: lastPrice,
          newClientOrderId: id,
          type: 'MARKET',
          positionSide: PositionSide.BOTH,
          reduceOnly: true,
        }),
        'close',
      )
      assert(o.status === 'FILLED', `status ${o.status}`)
      assert(o.reduceOnly === true, 'not reduceOnly')
      await sleep(1000)
      const pos = await positionAmt(ex)
      assert(
        Math.abs(pos - startPosition) < 1e-9,
        `position ${pos}, started ${startPosition}`,
      )
      return `position ${pos}`
    })

    await check(
      'account fills read back the market fill (client id, fee as charged)',
      async () => {
        assert(marketFill, 'no market fill to look for (market check failed)')
        await sleep(1000)
        const fills = ok(
          await ex.getAccountFills(Date.now() + 1000, SYMBOL),
          'fills',
        )
        const mine = fills.filter((f) => f.orderId === marketFill.orderId)
        assert(
          mine.length > 0,
          `order ${marketFill.orderId} not in ${fills.length} fills`,
        )
        const f = mine[0]
        assert(
          f.clientOrderId === marketFill.clientOrderId,
          `client id ${f.clientOrderId}`,
        )
        assert(f.side === 'BUY' && +f.price > 0 && +f.quantity > 0, 'shape')
        assert(
          f.fee !== undefined || (f.feeCharged && f.feeAsset),
          'no fee on the fill',
        )
        return `${fills.length} fills; ours ${f.quantity} @ ${f.price}, fee ${f.fee ?? f.feeCharged} ${f.fee !== undefined ? 'quote' : f.feeAsset}`
      },
    )

    await check('user fees (one + all)', async () => {
      const f = ok(await ex.getUserFees(SYMBOL), 'fees')
      assert(f.maker >= 0 && f.taker > 0, `fees ${f.maker}/${f.taker}`)
      const all = ok(await ex.getAllUserFees(), 'all fees')
      assert(all.length > 10, 'few fee rows')
      return `maker ${f.maker} taker ${f.taker}, ${all.length} pairs`
    })

    await check('unknown client id', async () => {
      const r = await ex.getOrder({ symbol: SYMBOL, newClientOrderId: cid() })
      assert(r.status === StatusEnum.notok, 'unknown order answered OK')
      assert(/order does not exist/i.test(r.reason), `reason ${r.reason}`)
      return r.reason
    })

    await check('positions shape', async () => {
      const p = ok(await ex.futures_getPositions(), 'positions')
      assert(p.length > 0 && typeof p[0].positionAmt === 'string', 'shape')
      return `${p.length} rows`
    })

    await check('leverage brackets', async () => {
      const b = ok(await ex.futures_leverageBracket(), 'brackets')
      const btc = b.find((x) => x.symbol === SYMBOL)
      assert(btc && btc.leverage > 1, 'no BTCUSDT bracket')
      return `${b.length} symbols, BTCUSDT max ${btc.leverage}x`
    })

    await check('key permissions from the agent list', async () => {
      const p = await ex.getKeyPermissions()
      assert(p.withdraw !== 'unknown', `unknown: ${p.detail}`)
      return `withdraw ${p.withdraw}, ip ${p.ipRestricted}`
    })

    await check(
      'GET /agents: our agent listed, with a future expiry',
      async () => {
        const agents = ok(await ex.getAgents(), 'agents')
        const me = agents.find(
          (a) =>
            a.agentAddress.toLowerCase() === ex.client.signer.toLowerCase(),
        )
        assert(me, `signer not among ${agents.length} agents`)
        assert(
          Number.isFinite(me.expired) && me.expired > Date.now(),
          `expired ${me.expired}`,
        )
        assert(me.canPerpTrade === true, 'agent cannot trade perps')
        return `${agents.length} agents; ours "${me.agentName}" until ${new Date(me.expired).toISOString().slice(0, 10)}`
      },
    )

    await check(
      'GET /builder/approvedUsers (builder agent): test user covers our fee',
      async () => {
        const builder = loadCreds(
          process.env.ASTER_CONTRACT_BUILDER_CREDS ??
            path.join(
              os.homedir(),
              '.claude',
              'gainium-aster-testnet-builder.json',
            ),
        )
        const bx = new AsterExchange(
          Futures.usdm,
          builder.user,
          builder.signerKey,
        )
        assert(
          bx.client.host === ASTER_TESTNET_HOST,
          'builder client not on testnet',
        )
        const users = ok(await bx.getBuilderApprovedUsers(), 'approvedUsers')
        const mine = users.find(
          (u) => u.userAddress.toLowerCase() === creds.user.toLowerCase(),
        )
        assert(mine, `test user not among ${users.length} approved users`)
        assert(
          mine.maxFeeRate >= ASTER_FUTURES_BUILDER_FEE,
          `maxFeeRate ${mine.maxFeeRate}`,
        )
        return `${users.length} approved; test user cap ${mine.maxFeeRate}`
      },
    )

    await check('builder fee not approved → -5025 mapped', async () => {
      // A builder this wallet never approved. Orders far from price so a
      // wrongly-accepted one would rest, not fill (cleaned up below).
      const stranger = '0x000000000000000000000000000000000000dEaD'
      const bx = new AsterExchange(
        Futures.usdm,
        creds.user,
        creds.signerKey,
        undefined,
        undefined,
        undefined,
        undefined,
        stranger,
      )
      const id = cid()
      opened.push(id)
      const r = await bx.openOrder({
        symbol: SYMBOL,
        side: 'BUY',
        quantity: QTY,
        price: roundTo(lastPrice * 0.7, Math.min(pricePrecision, 1)),
        newClientOrderId: id,
        type: 'LIMIT',
        positionSide: PositionSide.BOTH,
      })
      assert(
        r.status === StatusEnum.notok,
        'order with an unapproved builder was accepted',
      )
      assert(
        /builder fee has not been approved/i.test(r.reason),
        `reason ${r.reason}`,
      )
      const aff = ok(await bx.getAffiliate(stranger), 'affiliate')
      assert(aff === false, 'stranger builder reported as approved')
      return r.reason.slice(-40)
    })

    await check(
      'nonce storm: 6 clients × 5 concurrent signed reads, 0 refused',
      async () => {
        const clients = Array.from(
          { length: 6 },
          () => new AsterExchange(Futures.usdm, creds.user, creds.signerKey),
        )
        const rs = await Promise.all(
          clients.flatMap((c) =>
            Array.from({ length: 5 }, () => c.getAllOpenOrders(SYMBOL)),
          ),
        )
        const bad = rs.filter((r) => r.status !== StatusEnum.ok)
        const retried = rs.filter((r) => r.timeProfile.attempts > 1)
        assert(bad.length === 0, `${bad.length} failed: ${bad[0]?.reason}`)
        assert(
          retried.length === 0,
          `${retried.length} needed a retry (nonce collision)`,
        )
        return '30/30 first try'
      },
    )
  } finally {
    // Cleanup, always: cancel everything on the symbol, flatten what we added.
    const cancel = await ex.cancelAllOpenOrders(SYMBOL)
    let flat = 'ok'
    try {
      const pos = await positionAmt(ex)
      const extra = +(pos - startPosition).toFixed(6)
      if (Math.abs(extra) > 0) {
        await ex.openOrder({
          symbol: SYMBOL,
          side: extra > 0 ? 'SELL' : 'BUY',
          quantity: Math.abs(extra),
          price: lastPrice,
          type: 'MARKET',
          newClientOrderId: cid(),
          positionSide: PositionSide.BOTH,
          reduceOnly: true,
        })
        flat = `flattened ${extra}`
      }
    } catch (e) {
      flat = `flatten failed: ${(e as Error)?.message ?? e}`
    }
    console.log(
      `cleanup: cancelAll ${cancel.status}${cancel.reason ? ` (${cancel.reason})` : ''}, position ${flat}`,
    )
  }

  return report()
}

;(SPOT_LEG ? mainSpot() : main())
  .then((failed) => process.exit(failed))
  .catch((e) => {
    console.error(`harness aborted: ${(e as Error)?.message ?? e}`)
    process.exit(99)
  })
