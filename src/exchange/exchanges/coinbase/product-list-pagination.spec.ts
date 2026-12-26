process.env.NODE_ENV = 'testing'

/**
 * Spec 075 — Coinbase `getAllExchangeInfo` read one page of products and
 * returned it as the whole list.
 *
 * The SDK's `getProducts` drops the pagination, so the REAL `ProductAPI` runs
 * here over a fake HTTP client; a stubbed `getProducts` would hide the defect.
 *
 * Run: `npm test` (mocha). No network / auth needed.
 */
import { describe, it } from 'mocha'
import { strict as assert } from 'assert'
import { ProductAPI } from 'coinbase-advanced-node'
import { Futures } from '../../types'
import CoinbaseExchange from './index'

type Params = Record<string, unknown>
type Page = { products?: unknown; pagination?: unknown }

const product = (i: number) => ({
  product_id: `P${i}-USD`,
  base_currency_id: `P${i}`,
  quote_currency_id: 'USD',
  base_min_size: '1',
  base_max_size: '1000',
  base_increment: '1',
  quote_min_size: '1',
  price_increment: '0.01',
})
const products = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => product(from + i))
const more = (next_cursor: string) => ({ has_next: true, next_cursor })
const end = { has_next: false, next_cursor: '' }

/** The exchange over a venue that answers with `reply`. */
function connector(reply: (params: Params, call: number) => Page) {
  const seen: Params[] = []
  const apiClient = {
    get: async (_url: string, config?: { params?: Params }) => {
      const params = { ...config?.params }
      seen.push(params)
      return { data: reply(params, seen.length) }
    },
  }
  const ex = new CoinbaseExchange(Futures.null, 'key', 'secret') as any
  ex.client = {
    rest: { product: new ProductAPI(apiClient as any, {} as any) },
  }
  ex.getClientWithDefaultKeys = () => undefined
  ex.checkLimits = async () => undefined
  return { ex, seen }
}

const read = async (reply: (params: Params, call: number) => Page) => {
  const { ex, seen } = connector(reply)
  const res = await ex.getAllExchangeInfo()
  return { res, seen }
}

describe('spec 075 — Coinbase product list', () => {
  it('§1.1 reads every page', async () => {
    const { res, seen } = await read(({ cursor }) =>
      !cursor
        ? { products: products(0, 4), pagination: more('a') }
        : cursor === 'a'
          ? { products: products(4, 8), pagination: more('b') }
          : { products: products(8, 10), pagination: end },
    )
    assert.equal(res.status, 'OK')
    assert.deepEqual(
      res.data.map((p: any) => p.pair),
      products(0, 10).map((p) => p.product_id),
    )
    assert.deepEqual(
      seen.map((s) => s.cursor),
      [undefined, 'a', 'b'],
    )
  })

  it('§1.1 counts a repeated product once', async () => {
    const { res } = await read(({ cursor }) =>
      cursor
        ? { products: products(3, 6), pagination: end }
        : { products: products(0, 4), pagination: more('a') },
    )
    assert.equal(res.data.length, 6)
  })

  it('§1.3 one page: one request, as before', async () => {
    const { res, seen } = await read(() => ({
      products: products(0, 5),
      pagination: end,
    }))
    assert.equal(res.data.length, 5)
    assert.deepEqual(seen, [{ limit: 999 }])
  })

  it('§1.3 a reply without pagination is one page', async () => {
    const { res, seen } = await read(() => ({ products: products(0, 5) }))
    assert.equal(res.data.length, 5)
    assert.equal(seen.length, 1)
  })

  const first = { products: products(0, 4), pagination: more('a') }
  const broken: [string, (params: Params, call: number) => Page][] = [
    [
      'a failed page',
      ({ cursor }) => {
        if (cursor) throw new Error('bad request')
        return first
      },
    ],
    ['a page without a product list', ({ cursor }) => (cursor ? {} : first)],
    [
      'more pages but no cursor',
      () => ({ products: products(0, 4), pagination: { has_next: true } }),
    ],
    ['a cursor that does not advance', () => first],
    [
      'an empty page that says there is more',
      (_, call) =>
        call === 1 ? first : { products: [], pagination: more(`c${call}`) },
    ],
    [
      'a list that never ends',
      (_, call) => ({
        products: products(call, call + 1),
        pagination: more(`c${call}`),
      }),
    ],
  ]
  for (const [name, reply] of broken) {
    it(`§1.2 ${name} is an error, not a partial list`, async () => {
      const { res, seen } = await read(reply)
      assert.equal(res.status, 'NOTOK')
      assert.ok(res.reason)
      assert.ok(!res.data, 'no partial data')
      assert.ok(seen.length <= 20, `${seen.length} requests`)
    })
  }
})
