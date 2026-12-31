process.env.NODE_ENV = 'testing'

/**
 * Spec 082 — an account read that left builder dexes out says which, and a
 * full read leaves none out. No network: the per-dex reads are stubbed.
 * Run: `npm test`.
 */
import { afterEach, beforeEach, describe, it } from 'mocha'
import { strict as assert } from 'assert'
import { Futures, StatusEnum } from '../../types'
import HyperliquidExchange, { HyperliquidAssets } from '.'

const DEXES = ['aaa', 'bbb']
let wallet = 0

const setup = () => {
  wallet += 1
  const ex = new HyperliquidExchange(
    Futures.usdm,
    `0x${`${wallet}`.padStart(40, '2')}`,
    `0x${'11'.repeat(32)}`,
  ) as any
  const asked: string[] = []
  const name = (dex?: string) => dex ?? 'native'
  const symbolOf = (dex?: string) => (dex ? `${dex}:X-USDC` : 'X-USDC')
  ex.fetchOpenOrdersForDex = async (dex: any, timeProfile: any) => {
    asked.push(name(dex))
    return { timeProfile, orders: [{ coin: symbolOf(dex) }] }
  }
  ex.fetchClearinghouseState = async (dex: any, timeProfile: any) => {
    asked.push(name(dex))
    return {
      timeProfile,
      state: { assetPositions: [{ coin: symbolOf(dex) }] },
    }
  }
  ex.convertOrder = async (o: any) => ({ symbol: o.coin })
  ex.convertPosition = async (o: any) => ({ symbol: o.coin })
  return { ex, asked }
}

describe('spec 082 — hyperliquid short account reads', () => {
  const assets = HyperliquidAssets.getInstance() as any
  const realNow = Date.now
  let now = realNow()
  let saved: any

  beforeEach(() => {
    saved = {
      updateAssets: assets.updateAssets,
      futuresByPair: assets.futuresByPair,
      futuresByCode: assets.futuresByCode,
      dexNames: assets.dexNames,
      unlistedDexes: assets.unlistedDexes,
      lastUpdateFutures: assets.lastUpdateFutures,
    }
    now = realNow()
    Date.now = () => now
    assets.updateAssets = async () => undefined
    assets.dexNames = new Set(DEXES)
    assets.unlistedDexes = []
    assets.lastUpdateFutures = now
    assets.futuresByPair = new Map([
      ['X-USDC', { dexName: null }],
      ...DEXES.map((d) => [`${d}:X-USDC`, { dexName: d }] as const),
    ] as any)
  })
  afterEach(() => {
    Date.now = realNow
    Object.assign(assets, saved)
  })

  /** Sweep once, then stay idle past the activity time but not the sweep's. */
  const idle = async (ex: any) => {
    const first = await ex.getAllOpenOrders(undefined, true)
    assert.equal(first.data.length, 3)
    assert.equal(first.skippedDexes, undefined)
    now += 6 * 60_000
  }

  it('§4.1 orders: the idle short list names the skipped dexes', async () => {
    const { ex } = setup()
    await idle(ex)
    const res = await ex.getAllOpenOrders(undefined, true)
    assert.equal(res.status, StatusEnum.ok)
    assert.deepEqual(
      res.data.map((o: any) => o.symbol),
      ['X-USDC'],
    )
    assert.deepEqual(res.skippedDexes, DEXES)
    assert.equal(res.incomplete, undefined)
  })

  it('§4.1 positions: the same', async () => {
    const { ex } = setup()
    ex.fetchClearinghouseState = async (_d: any, timeProfile: any) => ({
      timeProfile,
      state: { assetPositions: [] },
    })
    assert.equal((await ex.futures_getPositions()).skippedDexes, undefined)
    const res = await ex.futures_getPositions()
    assert.deepEqual(res.skippedDexes, DEXES)
    assert.equal(res.incomplete, undefined)
  })

  it('§4.2 orders of one symbol: its dex only, never skipped', async () => {
    const { ex, asked } = setup()
    await idle(ex)
    for (const [symbol, dex] of [
      ['bbb:X-USDC', 'bbb'],
      ['X-USDC', 'native'],
    ]) {
      asked.length = 0
      const res = await ex.getAllOpenOrders(symbol)
      assert.equal(res.data, 1)
      assert.equal(res.skippedDexes, undefined)
      assert.deepEqual(asked, [dex])
    }
  })

  it('§4.2 orders of an unlisted symbol: the plan, and what it skipped', async () => {
    const { ex, asked } = setup()
    await idle(ex)
    asked.length = 0
    const res = await ex.getAllOpenOrders('ccc:X-USDC')
    assert.deepEqual(asked, ['native'])
    assert.deepEqual(res.skippedDexes, DEXES)
  })

  it('§4.3 positions of one symbol: its dex is always asked', async () => {
    const { ex, asked } = setup()
    const read = ex.fetchClearinghouseState
    ex.fetchClearinghouseState = async (_d: any, timeProfile: any) => ({
      timeProfile,
      state: { assetPositions: [] },
    })
    await ex.futures_getPositions()
    ex.fetchClearinghouseState = read
    const res = await ex.futures_getPositions('bbb:X-USDC')
    assert.deepEqual(asked, ['native', 'bbb'])
    assert.ok(res.data.some((p: any) => p.symbol === 'bbb:X-USDC'))
    assert.deepEqual(res.skippedDexes, ['aaa'])
  })

  it('§4.4 a full read asks every dex, idle or not', async () => {
    const { ex, asked } = setup()
    await idle(ex)
    for (const read of [
      () => ex.getAllOpenOrdersFull(undefined, true),
      () => ex.futures_getPositionsFull(),
      () => ex.futures_getPositionsFull(),
    ]) {
      asked.length = 0
      const res = await read()
      assert.deepEqual(asked, ['native', ...DEXES])
      assert.equal(res.data.length, 3)
      assert.equal(res.skippedDexes, undefined)
      assert.equal(res.incomplete, undefined)
      now += 6 * 60_000
    }
  })

  it('§4.5 a dex list that is short is never passed off as whole', async () => {
    for (const unlisted of [['ccc'], ['*']]) {
      const { ex } = setup()
      assets.unlistedDexes = unlisted
      const routine = await ex.getAllOpenOrders(undefined, true)
      assert.deepEqual(routine.skippedDexes, unlisted)
      assert.equal(routine.incomplete, undefined)
      for (const res of [
        await ex.getAllOpenOrdersFull(undefined, true),
        await ex.futures_getPositionsFull(),
      ]) {
        assert.equal(res.status, StatusEnum.ok)
        assert.equal(res.incomplete, true)
        assert.deepEqual(res.skippedDexes, unlisted)
      }
    }
  })

  it('§4.5 a full read loads a short dex list again', async () => {
    const { ex, asked } = setup()
    assets.unlistedDexes = ['ccc']
    assets.updateAssets = async () => {
      assets.dexNames = new Set([...DEXES, 'ccc'])
      assets.unlistedDexes = []
    }
    const res = await ex.getAllOpenOrdersFull(undefined, true)
    assert.deepEqual(asked, ['native', ...DEXES, 'ccc'])
    assert.equal(res.incomplete, undefined)
  })

  it('§4.5 a dex whose market list fails is known as unlisted, until it loads', async () => {
    const realUpdate = saved.updateAssets
    const { client, checkLimits } = assets
    let broken = true
    let loads = 0
    assets.checkLimits = async () => undefined
    assets.client = {
      spotMeta: async () => ({ tokens: [{ index: 0, name: 'USDC' }] }),
      perpDexs: async () => [null, { name: 'aaa' }, { name: 'bbb' }],
      meta: async (q?: { dex: string }) => {
        if (!q) loads += 1
        if (q?.dex === 'bbb' && broken) throw new Error('429')
        return { universe: [{ name: q ? `${q.dex}:X` : 'X' }] }
      },
      transport: { request: async () => [] },
    }
    assets.updateAssets = realUpdate
    try {
      assets.lastUpdateFutures = 0
      assert.deepEqual(await assets.listDexNames(), ['aaa'])
      assert.deepEqual(assets.getUnlistedDexes(), ['bbb'])
      broken = false
      // Too soon: neither read loads it again.
      await assets.listAllDexNames()
      now += 61_000
      // A routine read keeps its own, slower interval.
      await assets.listDexNames()
      assert.equal(loads, 1)
      assert.deepEqual(await assets.listAllDexNames(), ['aaa', 'bbb'])
      assert.deepEqual(assets.getUnlistedDexes(), [])
      assert.equal(loads, 2)
    } finally {
      Object.assign(assets, { client, checkLimits })
    }
  })

  it('§4.7 an error retry is still a full read', async () => {
    const { ex } = setup()
    const calls: any[][] = []
    ex.handleHyperliquidErrors =
      (_cb: unknown, ...args: any[]) =>
      () =>
        calls.push(args)
    assets.updateAssets = async () => {
      throw new Error('429')
    }
    assets.unlistedDexes = ['ccc']
    await ex.getAllOpenOrdersFull(undefined, true)
    await ex.futures_getPositionsFull()
    assert.deepEqual(calls[0].slice(0, -1), [undefined, true, true])
    assert.deepEqual(calls[1].slice(0, -1), [undefined, true])
  })
})
