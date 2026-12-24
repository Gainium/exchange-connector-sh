process.env.NODE_ENV = 'testing'

/**
 * Spec 072 — on a live Kraken Futures order, `/orders/status` gives the
 * quantity still open. Read as the original size, an order for 134 with 85
 * filled and 49 open came back FILLED.
 *
 * Run: `npm test` (mocha). No network / auth — the Kraken client is stubbed.
 */
import { describe, it, before } from 'mocha'
import { Futures } from '../../types'
import KrakenExchange from './index'

const CLI_ORD_ID = 'D-BO-TestTestTestTestTestTestTestTest'
const ORDER_ID = 'a31b327f-c7bb-479d-8f26-004cdfbb4849'

function makeExchange(status: string, quantity: number, filled: number) {
  const ex: any = new KrakenExchange(Futures.usdm, '', '')
  ex.checkLimits = async () => undefined
  ex.normalizeSymbol = async (s: string) => s
  ex.toKrakenSymbol = async () => 'PF_XRPUSD'
  ex.futures_getAvgFillPrice = async () => 0.7424
  ex.derivativesClient = {
    submitOrder: async () => ({
      result: 'success',
      sendStatus: { status: 'placed', order_id: ORDER_ID, orderEvents: [{}] },
    }),
    getOrderStatus: async () => ({
      result: 'success',
      orders: [
        {
          status,
          order: {
            type: 'ORDER',
            orderId: ORDER_ID,
            cliOrdId: CLI_ORD_ID,
            symbol: 'PF_XRPUSD',
            side: 'sell',
            quantity,
            filled,
            limitPrice: 0.7424,
            reduceOnly: false,
            timestamp: '2026-11-17T23:15:35.000Z',
            lastUpdateTimestamp: '2026-11-17T23:15:36.000Z',
          },
        },
      ],
    }),
    getOrderEvents: async () => ({ elements: [] }),
  }
  return ex
}

const summary = (res: any) =>
  `${res.data?.status} ${+res.data?.executedQty}/${+res.data?.origQty}`

const cases: [string, string, number, number, string][] = [
  [
    '§4.1 85 filled, 49 open',
    'ENTERED_BOOK',
    49,
    85,
    'PARTIALLY_FILLED 85/134',
  ],
  ['§4.1 no float noise', 'ENTERED_BOOK', 0.2, 0.1, 'PARTIALLY_FILLED 0.1/0.3'],
  ['§4.2 equal halves', 'ENTERED_BOOK', 2, 2, 'PARTIALLY_FILLED 2/4'],
  [
    '§4.3 small first fill',
    'ENTERED_BOOK',
    416,
    108,
    'PARTIALLY_FILLED 108/524',
  ],
  ['§4.4 live, nothing open', 'ENTERED_BOOK', 0, 134, 'FILLED 134/134'],
  ['§4.5 executed, full size', 'FULLY_EXECUTED', 134, 134, 'FILLED 134/134'],
  ['§4.5 executed, nothing open', 'FULLY_EXECUTED', 0, 134, 'FILLED 134/134'],
  ['§4.6 unfilled', 'ENTERED_BOOK', 134, 0, 'NEW 0/134'],
  ['§4.6 tiny unfilled size', 'ENTERED_BOOK', 1e-7, 0, 'NEW 0/1e-7'],
  ['§4.6 cancelled', 'CANCELLED', 134, 0, 'CANCELED 0/134'],
]

describe('spec 072 kraken futures order status: quantity is what is open', () => {
  for (const [label, status, quantity, filled, want] of cases) {
    it(`${label} -> ${want}`, async () => {
      const got = summary(
        await makeExchange(status, quantity, filled).getOrder({
          symbol: 'XRP-USD',
          newClientOrderId: CLI_ORD_ID,
        }),
      )
      if (got !== want) throw new Error(`got ${got} want ${want}`)
    })
  }

  describe('§4.7 placement answer', () => {
    let got = ''
    before(async () => {
      got = summary(
        await makeExchange('ENTERED_BOOK', 49, 85).openOrder({
          symbol: 'XRP-USD',
          side: 'SELL',
          quantity: 134,
          price: 0.7424,
          newClientOrderId: CLI_ORD_ID,
          type: 'LIMIT',
        }),
      )
    })
    it('part-filled on placement -> PARTIALLY_FILLED 85/134', () => {
      const want = 'PARTIALLY_FILLED 85/134'
      if (got !== want) throw new Error(`got ${got} want ${want}`)
    })
  })
})
