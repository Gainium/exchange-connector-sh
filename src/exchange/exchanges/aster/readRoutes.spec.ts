process.env.NODE_ENV = 'testing'

/**
 * The two read routes main-app's Aster agent-expiry sync and builder-fee
 * re-check call: `GET /agents` and `GET /builder/approvedUsers`. Offline,
 * over P0 captures (addresses replaced by placeholders).
 *
 * The approved-users list must be complete or NOTOK: main-app reads a wallet
 * missing from it as "no longer approves", so a partial list would mark real
 * approvals revoked.
 */
import { describe, it, beforeEach, afterEach } from 'mocha'
import assert from 'node:assert/strict'
import * as fs from 'fs'
import * as path from 'path'
import AsterExchange, { asterAgentRow } from './index'
import limitHelper from './limit'
import { ExchangeService } from '../../exchange.service'
import { ExchangeController } from '../../exchange.controller'
import { ExchangeEnum, Futures, StatusEnum } from '../../types'
import ExchangeChooser from '../../helpers/exchangeChooser'

const FIX = path.join(__dirname, 'fixtures')
type Fixture = { status: number; body: unknown }
const fixture = (name: string): Fixture =>
  JSON.parse(fs.readFileSync(path.join(FIX, `${name}.json`), 'utf8'))

const KEY = '0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318'
const USER = '0x63FaC9201494f0bd17B9892B9fae4d52fe3BD377'

type Answer = Fixture | Error
const answering = (fn: (u: URL) => Answer) => {
  const ex = new AsterExchange(Futures.usdm, USER, KEY)
  ;(ex as unknown as { retry: number }).retry = 1
  ex.client.nonce = async () => 1
  const urls: URL[] = []
  ex.client.fetchImpl = async (url) => {
    const u = new URL(url)
    urls.push(u)
    const f = fn(u)
    if (f instanceof Error) throw f
    return {
      status: f.status,
      text: async () => JSON.stringify(f.body),
      headers: { forEach: () => undefined },
    }
  }
  return { ex, urls }
}

/** A page of approvedUserList built from the captured page's row shape. */
const capturedRow = (
  fixture('builder-approvedUserList').body as {
    rows: Record<string, unknown>[]
  }
).rows[0]
const page = (users: string[], hasMore: boolean | undefined): Fixture => ({
  status: 200,
  body: {
    rows: users.map((u, i) => ({
      ...capturedRow,
      userAddress: u,
      maxFeeRate: i % 2 ? '0.00045' : 0.0005,
    })),
    total: 0,
    currentPage: 0,
    totalPages: 0,
    pageSize: 1000,
    ...(hasMore === undefined ? {} : { hasMore }),
  },
})
const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}`

beforeEach(() => limitHelper.reset())

describe('aster GET /agents', () => {
  it('maps the captured agent list: address, name, expiry ms, permissions', async () => {
    const { ex, urls } = answering(() => fixture('getAgents'))
    const res = await ex.getAgents()
    assert.equal(res.status, StatusEnum.ok)
    const raw = (fixture('getAgents').body as Record<string, unknown>[])[0]
    assert.deepEqual(res.data[0], {
      agentAddress: raw.agentAddress,
      agentName: 'GainiumProbe',
      expired: 1799851040648,
      ipWhitelist: '',
      canRead: true,
      canSpotTrade: false,
      canPerpTrade: true,
      canWithdraw: false,
    })
    assert.equal(urls[0].pathname, '/fapi/v3/agent')
    assert.ok(urls[0].searchParams.get('signature'))
  })

  it('an expiry sent as a string still comes back as a number', () => {
    assert.equal(
      asterAgentRow({ expired: '1799851040648' }).expired,
      1799851040648,
    )
  })

  it('a removed agent reads as the auth refusal main-app classifies', async () => {
    const { ex } = answering(() => fixture('balance-removed'))
    const res = await ex.getAgents()
    assert.equal(res.status, StatusEnum.notok)
    assert.match(res.reason.toLowerCase(), /invalid api-key/)
  })
})

describe('aster GET /builder/approvedUsers', () => {
  it('the captured page: one user, cap 0.0005, flattened', async () => {
    const { ex, urls } = answering(() => fixture('builder-approvedUserList'))
    const res = await ex.getBuilderApprovedUsers()
    assert.equal(res.status, StatusEnum.ok)
    assert.deepEqual(res.data, [
      {
        userAddress: '0x00000000000000000000000000000000a57e7001',
        maxFeeRate: 0.0005,
      },
    ])
    assert.equal(urls.length, 1)
    assert.equal(urls[0].pathname, '/fapi/v3/builder/approvedUserList')
    assert.equal(urls[0].searchParams.get('page'), '1')
    assert.equal(urls[0].searchParams.get('limit'), '1000')
  })

  it('pages until hasMore is false and returns every row', async () => {
    const pages = [
      page([addr(1), addr(2)], true),
      page([addr(3)], true),
      page([addr(4)], false),
    ]
    const { ex, urls } = answering(
      (u) => pages[+u.searchParams.get('page') - 1],
    )
    const res = await ex.getBuilderApprovedUsers()
    assert.equal(res.status, StatusEnum.ok)
    assert.deepEqual(
      res.data.map((r) => r.userAddress),
      [addr(1), addr(2), addr(3), addr(4)],
    )
    // A string fee rate is a number on the way out.
    assert.deepEqual(
      res.data.map((r) => r.maxFeeRate),
      [0.0005, 0.00045, 0.0005, 0.0005],
    )
    assert.deepEqual(
      urls.map((u) => u.searchParams.get('page')),
      ['1', '2', '3'],
    )
  })

  it('a failed page fails the whole call: never a partial list', async () => {
    const { ex } = answering((u) =>
      u.searchParams.get('page') === '1'
        ? page([addr(1)], true)
        : { status: 503, body: '' },
    )
    const res = await ex.getBuilderApprovedUsers()
    assert.equal(res.status, StatusEnum.notok)
    assert.equal(res.data, null)
  })

  it('a page that does not say whether more follow fails the call', async () => {
    const { ex } = answering(() => page([addr(1)], undefined))
    const res = await ex.getBuilderApprovedUsers()
    assert.equal(res.status, StatusEnum.notok)
    assert.match(res.reason, /unexpected answer/)
  })

  it('the builder endpoint not enabled (-5049) is NOTOK, not an empty list', async () => {
    const { ex } = answering(() => ({
      status: 400,
      body: { code: -5049, msg: 'Builder is not allowed to query.' },
    }))
    const res = await ex.getBuilderApprovedUsers()
    assert.equal(res.status, StatusEnum.notok)
  })

  it('an empty, complete list is OK and empty', async () => {
    const { ex } = answering(() => page([], false))
    const res = await ex.getBuilderApprovedUsers()
    assert.equal(res.status, StatusEnum.ok)
    assert.deepEqual(res.data, [])
  })
})

describe('the routes, through the controller and service', () => {
  const realFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = realFetch
  })
  const headers = (exchange: ExchangeEnum) =>
    ({ key: USER, secret: KEY, exchange }) as unknown as Parameters<
      ExchangeController['getAgents']
    >[0]

  it('GET /agents and GET /builder/approvedUsers reach the Aster adapter with the header credentials', async () => {
    const seen: URL[] = []
    globalThis.fetch = (async (url: string) => {
      const u = new URL(url)
      seen.push(u)
      const f =
        u.pathname === '/fapi/v3/agent'
          ? fixture('getAgents')
          : fixture('builder-approvedUserList')
      return new Response(JSON.stringify(f.body), { status: 200 })
    }) as typeof fetch
    const controller = new ExchangeController(new ExchangeService())
    const agents = await controller.getAgents(headers(ExchangeEnum.asterUsdm))
    const users = await controller.getBuilderApprovedUsers(
      headers(ExchangeEnum.asterUsdm),
    )
    assert.equal(agents.status, StatusEnum.ok)
    assert.equal(agents.data[0].agentName, 'GainiumProbe')
    assert.equal(users.status, StatusEnum.ok)
    assert.equal(users.data[0].maxFeeRate, 0.0005)
    assert.deepEqual(
      seen.map((u) => u.pathname),
      ['/fapi/v3/agent', '/fapi/v3/builder/approvedUserList'],
    )
    // Signed as the header's wallet.
    assert.equal(seen[0].searchParams.get('user'), USER)
  })

  it('other venues answer NOTOK "Method not supported"', async () => {
    const b = ExchangeChooser.chooseExchangeFactory(ExchangeEnum.binanceUsdm)(
      '',
      '',
    )
    assert.equal((await b.getAgents()).reason, 'Method not supported')
    assert.equal(
      (await b.getBuilderApprovedUsers()).reason,
      'Method not supported',
    )
  })
})
