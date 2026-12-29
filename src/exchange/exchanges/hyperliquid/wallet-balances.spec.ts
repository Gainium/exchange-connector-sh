process.env.NODE_ENV = 'testing'

/**
 * Spec 080: the perps balance names the wallet each part of the money is in.
 *
 * Run: `npm test` (mocha). No network: the venue client is stubbed.
 */
import assert from 'assert'
import { describe, it, beforeEach, afterEach } from 'mocha'
import { Futures, StatusEnum } from '../../types'
import HyperliquidExchange, { HyperliquidAssets } from './index'

const PRIVATE_KEY =
  '0x0123456789012345678901234567890123456789012345678901234567890123'

// Dex activity and the abstraction mode are remembered per address, so every
// case gets an address of its own.
let seq = 0
const nextAddress = () => `0x${(++seq).toString(16).padStart(40, 'a')}`

type State = { accountValue: number; withdrawable: number }
type Venue = Record<string, State | Error>

const EMPTY: State = { accountValue: 0, withdrawable: 0 }

const assets = HyperliquidAssets.getInstance() as any
const original = {
  listDexNames: assets.listDexNames,
  listFuturesAssets: assets.listFuturesAssets,
}

function build(venue: Venue, mode: string | null = 'default') {
  const ex = new HyperliquidExchange(
    Futures.usdm,
    nextAddress(),
    PRIVATE_KEY,
    '',
    undefined,
    undefined,
    undefined,
    undefined,
    false,
  ) as any
  const asked: string[] = []
  ex.checkLimits = async () => undefined
  ex.getAccountAbstraction = async () => mode
  ex.infoClient = {
    clearinghouseState: async ({ dex }: { dex?: string }) => {
      asked.push(dex ?? '')
      const state = venue[dex ?? ''] ?? EMPTY
      if (state instanceof Error) throw state
      return {
        assetPositions: [],
        marginSummary: { accountValue: `${state.accountValue}` },
        withdrawable: `${state.withdrawable}`,
      }
    },
  }
  return { ex, asked, venue }
}

const down = () => new Error('venue down')

async function read(ex: any) {
  const r = await ex.futures_getBalance()
  assert.strictEqual(r.status, StatusEnum.ok, r.reason)
  return r.data as any[]
}
const usdc = (rows: any[]) => rows.find((r) => r.asset === 'USDC')

describe('Hyperliquid perps balance per wallet (spec 080)', () => {
  beforeEach(() => {
    assets.listDexNames = async () => ['xyz', 'flx', 'km']
    assets.listFuturesAssets = async () => [
      { dexName: 'xyz', quoteAsset: 'USDC' },
      { dexName: 'flx', quoteAsset: 'USDC' },
      { dexName: 'km', quoteAsset: 'USDH' },
    ]
  })
  afterEach(() => Object.assign(assets, original))

  it('§4.1 money only in a builder-market wallet: the main wallet reads 0', async () => {
    const { ex } = build({
      xyz: { accountValue: 2000, withdrawable: 2000 },
    })
    assert.deepStrictEqual(usdc(await read(ex)), {
      asset: 'USDC',
      free: 2000,
      locked: 0,
      wallets: [
        { wallet: '', free: 0, locked: 0 },
        { wallet: 'xyz', free: 2000, locked: 0 },
      ],
    })
  })

  it('§4.1 money only in the main wallet: no builder-market wallet is listed', async () => {
    const { ex } = build({ '': { accountValue: 7000, withdrawable: 6500 } })
    assert.deepStrictEqual(usdc(await read(ex)), {
      asset: 'USDC',
      free: 6500,
      locked: 500,
      wallets: [{ wallet: '', free: 6500, locked: 500 }],
    })
  })

  it('§4.2 the totals stay the sum of all wallets, per collateral', async () => {
    const { ex } = build({
      '': { accountValue: 500, withdrawable: 400 },
      xyz: { accountValue: 300, withdrawable: 100 },
      km: { accountValue: 50, withdrawable: 50 },
    })
    const rows = await read(ex)
    assert.strictEqual(usdc(rows).free, 500)
    assert.strictEqual(usdc(rows).locked, 300)
    assert.deepStrictEqual(
      rows.find((r) => r.asset === 'USDH'),
      {
        asset: 'USDH',
        free: 50,
        locked: 0,
        wallets: [{ wallet: 'km', free: 50, locked: 0 }],
      },
    )
  })

  it('§4.3 a wallet that could not be read is listed as unread, not as 0', async () => {
    const { ex } = build({
      '': { accountValue: 400, withdrawable: 400 },
      xyz: down(),
      km: down(),
    })
    const rows = await read(ex)
    assert.deepStrictEqual(usdc(rows).wallets, [
      { wallet: '', free: 400, locked: 0 },
      { wallet: 'xyz', free: null, locked: null },
    ])
    assert.deepStrictEqual(rows.find((r) => r.asset === 'USDH').wallets, [
      { wallet: 'km', free: null, locked: null },
    ])
  })

  it('§4.3 it stays unread until a read succeeds, without extra calls', async () => {
    const { ex, asked, venue } = build({
      '': { accountValue: 400, withdrawable: 400 },
      xyz: down(),
    })
    await read(ex)
    asked.length = 0
    // Between full sweeps an inactive wallet is not asked for.
    const rows = await read(ex)
    assert.deepStrictEqual(asked, [''])
    assert.strictEqual(
      usdc(rows).wallets.find((w: any) => w.wallet === 'xyz').free,
      null,
    )
    venue.xyz = { accountValue: 10, withdrawable: 10 }
    await ex.fetchClearinghouseState('xyz', ex.getEmptyTimeProfile())
    assert.strictEqual(
      usdc(await read(ex)).wallets.some((w: any) => w.free === null),
      false,
    )
  })

  it('§4.4 no wallet could be read: the whole read fails', async () => {
    const { ex } = build({ '': down(), xyz: down(), flx: down(), km: down() })
    const r = await ex.futures_getBalance()
    assert.strictEqual(r.status, StatusEnum.notok)
  })

  for (const mode of [null, 'dexAbstraction', 'somethingNew']) {
    it(`§4.5 mode ${mode}: no wallets, totals as before`, async () => {
      const { ex } = build(
        {
          '': { accountValue: 400, withdrawable: 400 },
          xyz: { accountValue: 10, withdrawable: 10 },
        },
        mode,
      )
      assert.deepStrictEqual(usdc(await read(ex)), {
        asset: 'USDC',
        free: 410,
        locked: 0,
      })
    })
    it(`§4.5 mode ${mode}: a funded wallet that cannot be read fails the read`, async () => {
      const { ex, venue } = build(
        {
          '': { accountValue: 400, withdrawable: 400 },
          xyz: { accountValue: 10, withdrawable: 10 },
        },
        mode,
      )
      await read(ex)
      venue.xyz = down()
      const r = await ex.futures_getBalance()
      assert.strictEqual(r.status, StatusEnum.notok)
    })
  }

  for (const mode of ['unifiedAccount', 'portfolioMargin']) {
    it(`§4.6 ${mode}: one pool, no wallets`, async () => {
      const { ex } = build({}, mode)
      ex.infoClient.spotClearinghouseState = async () => ({
        balances: [{ coin: 'USDC', total: '1000', hold: '250' }],
      })
      const ensure = assets.ensureSpotAssets
      assets.ensureSpotAssets = async () => undefined
      try {
        assert.deepStrictEqual(await read(ex), [
          { asset: 'USDC', free: 750, locked: 250 },
        ])
      } finally {
        assets.ensureSpotAssets = ensure
      }
    })
  }
})
