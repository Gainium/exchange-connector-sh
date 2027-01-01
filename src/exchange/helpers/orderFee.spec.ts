process.env.NODE_ENV = 'testing'

/**
 * Checks for the fee-normalisation the venue mappers share.
 *
 * This repo has no test runner (no jest/vitest, no `test` script — the
 * `.spec.ts` files here never run automatically), so this is a standalone
 * script:
 *
 *   npx ts-node --files --project tsconfig.json \
 *     src/exchange/helpers/orderFee.spec.ts
 *
 * The property worth protecting above all the others: **a fee we could not
 * observe is omitted, never reported as 0.** A `0` tells the caller the order
 * was free and replaces a roughly-right estimate with a definitely-wrong
 * observation; an absent field leaves the estimate in force. Every degenerate
 * input below is asserted to produce `{}` for that reason.
 */
import { describe, it } from 'mocha'
import {
  normalizeOrderFee,
  normalizeOrderFees,
  normalizeSidedOrderFee,
} from './orderFee'
import { bitgetSpotFeeDetail } from '../exchanges/bitget/fees'

function expect(label: string, actual: unknown, want: unknown) {
  it(label, () => {
    const ok = JSON.stringify(actual) === JSON.stringify(want)
    if (!ok) {
      throw new Error(
        `${label}: got ${JSON.stringify(actual)} want ${JSON.stringify(want)}`,
      )
    }
  })
}

describe('orderFee', () => {
  // 1) The happy path: one fee, one currency, ticker passed through upper-cased.
  expect('single fee', normalizeOrderFee('0.42', 'USDT', 'charge-positive'), {
    feePaid: '0.42',
    feeAsset: 'USDT',
  })
  expect(
    'lower-case ticker is normalised',
    normalizeOrderFee('1', 'usdt', 'charge-positive'),
    {
      feePaid: '1',
      feeAsset: 'USDT',
    },
  )

  // 2) Sign. Each venue states its own convention. OKX and Bitget report a
  //    CHARGE as negative (effect on the balance) and a rebate as positive;
  //    Hyperliquid, Binance, Bybit, KuCoin and Coinbase report a charge as
  //    positive and a rebate as negative. `feePaid` is the signed net cost:
  //    a rebate lowers it, and a net rebate is reported NEGATIVE (spec 067
  //    §2.1, superseding spec 032 §4.3, which dropped it).
  expect(
    'negative charge becomes the cost',
    normalizeOrderFee(-0.113, 'USDT', 'charge-negative'),
    {
      feePaid: '0.113',
      feeAsset: 'USDT',
    },
  )
  expect(
    'okx positive rebate is a negative cost (spec 067 §2.1)',
    normalizeOrderFee('0.02', 'USDT', 'charge-negative'),
    { feePaid: '-0.02', feeAsset: 'USDT' },
  )
  // OKX spot: the charge in `fee` (<= 0) and the credit in a SEPARATE
  // `rebate` field (>= 0, "" when none). Both are balance effects, so both are
  // fed charge-negative and net into one signed cost (spec 067 §3.1).
  const okxSpot = (fee: string, rebate: string) =>
    normalizeOrderFees(
      [
        { amount: fee, asset: 'USDT' },
        { amount: rebate, asset: rebate === '' ? '' : 'USDT' },
      ],
      'charge-negative',
      { zero: 'reported' },
    )
  expect('okx spot charge only', okxSpot('-0.08', ''), {
    feePaid: '0.08',
    feeAsset: 'USDT',
  })
  expect('okx spot rebate only (fee 0)', okxSpot('0', '0.004'), {
    feePaid: '-0.004',
    feeAsset: 'USDT',
  })
  expect('okx spot charge and rebate net', okxSpot('-0.01', '0.004'), {
    feePaid: `${0.01 - 0.004}`,
    feeAsset: 'USDT',
  })
  expect('okx spot reported zero is a free fill', okxSpot('0', ''), {
    feePaid: '0',
    feeAsset: 'USDT',
  })
  // Hyperliquid fills: `fee` positive for a charge, negative for a maker rebate
  // (taker fills always positive, maker fills on a rebate tier negative).
  const hlFills = (fees: string[]) =>
    normalizeOrderFees(
      fees.map((amount) => ({ amount, asset: 'USDC' })),
      'charge-positive',
    )
  expect('hyperliquid fee only', hlFills(['0.1']), {
    feePaid: '0.1',
    feeAsset: 'USDC',
  })
  expect('hyperliquid rebate only is a negative cost', hlFills(['-0.017784']), {
    feePaid: '-0.017784',
    feeAsset: 'USDC',
  })
  expect(
    'hyperliquid fee and rebate on one order net off',
    hlFills(['0.1', '-0.04']),
    {
      feePaid: `${0.1 - 0.04}`,
      feeAsset: 'USDC',
    },
  )
  expect(
    'mixed-sign fills netting to a rebate stay negative',
    hlFills(['0.01', '-0.04']),
    { feePaid: `${0.01 - 0.04}`, feeAsset: 'USDC' },
  )
  expect(
    'a currency that nets to a rebate stays in a breakdown, negative',
    normalizeOrderFees(
      [
        { amount: '-0.05', asset: 'USDT' },
        { amount: '0.002', asset: 'BNB' },
        { amount: '0.01', asset: 'USDT' },
      ],
      'charge-positive',
    ),
    {
      feeBreakdown: [
        { asset: 'USDT', amount: `${-0.05 + 0.01}` },
        { asset: 'BNB', amount: '0.002' },
      ],
    },
  )

  // 3) Nothing observable → nothing emitted. A zero is only a statement under
  //    `zero: 'reported'` (spec 067 §2.3); the default stays 'omitted'.
  for (const [label, amount] of [
    ['zero', '0'],
    ['zero number', 0],
    ['empty string', ''],
    ['undefined', undefined],
    ['null', null],
    ['NaN', 'not-a-number'],
  ] as [string, any][]) {
    expect(
      `no fee emitted for ${label}`,
      normalizeOrderFee(amount, 'USDT', 'charge-positive'),
      {},
    )
  }
  expect(
    'no fee emitted without a currency',
    normalizeOrderFee('0.5', '', 'charge-positive'),
    {},
  )
  expect(
    'no fee emitted for an all-empty list',
    normalizeOrderFees(
      [
        { amount: '0', asset: 'USDT' },
        { amount: null, asset: null },
      ],
      'charge-positive',
    ),
    {},
  )
  expect(
    'reported zero is emitted as 0',
    normalizeOrderFee('0', 'usdt', 'charge-positive', { zero: 'reported' }),
    { feePaid: '0', feeAsset: 'USDT' },
  )
  expect(
    'reported negated zero never prints -0',
    normalizeOrderFee('0', 'USDT', 'charge-negative', { zero: 'reported' }),
    { feePaid: '0', feeAsset: 'USDT' },
  )
  expect(
    'reported mode still omits a missing fee',
    normalizeOrderFee('', 'USDT', 'charge-negative', { zero: 'reported' }),
    {},
  )
  expect(
    'reported mode: lines netting to exactly zero are a free fill',
    normalizeOrderFees(
      [
        { amount: '0.5', asset: 'USDT' },
        { amount: '-0.5', asset: 'USDT' },
      ],
      'charge-positive',
      { zero: 'reported' },
    ),
    { feePaid: '0', feeAsset: 'USDT' },
  )

  // OKX spot names the fee and the rebate in different coins (a buy: fee in
  // base, rebate in quote; a sell: the reverse). Both 0 is one free fill, and it
  // needs a coin or main-app cannot book it (spec 087 §1).
  const okxTwoCoin = (
    fee: [string, string],
    rebate: [string, string],
    zero: 'reported' | 'omitted' = 'reported',
  ) =>
    normalizeOrderFees(
      [
        { amount: fee[0], asset: fee[1] },
        { amount: rebate[0], asset: rebate[1] },
      ],
      'charge-negative',
      { zero },
    )
  expect('two-coin zero on a buy', okxTwoCoin(['0', 'BTC'], ['0', 'EUR']), {
    feePaid: '0',
    feeAsset: 'BTC',
  })
  expect('two-coin zero on a sell', okxTwoCoin(['0', 'EUR'], ['0', 'BTC']), {
    feePaid: '0',
    feeAsset: 'EUR',
  })
  expect(
    'zero fee with a real rebate in another coin books the rebate',
    okxTwoCoin(['0', 'BTC'], ['0.004', 'EUR']),
    { feePaid: '-0.004', feeAsset: 'EUR' },
  )
  expect('two blank lines are no fee', okxTwoCoin(['', 'BTC'], ['', 'EUR']), {})
  expect('two coinless zeros are no fee', okxTwoCoin(['0', ''], ['0', '']), {})
  expect(
    'a two-coin zero on an unfilled order is no fee',
    okxTwoCoin(['0', 'BTC'], ['0', 'EUR'], 'omitted'),
    {},
  )

  // 4) Multiple lines in the SAME currency are summed — a partially filled order
  //    settles its fee per trade.
  expect(
    'same-currency lines are summed',
    normalizeOrderFees(
      [
        { amount: '0.1', asset: 'USDT' },
        { amount: '0.2', asset: 'USDT' },
      ],
      'charge-positive',
    ),
    { feePaid: '0.30000000000000004', feeAsset: 'USDT' },
  )

  // 5) Lines in DIFFERENT currencies are never added. `feePaid` is deliberately
  //    left unset so a consumer reading only `feePaid` cannot take one leg for
  //    the whole cost.
  const mixed = normalizeOrderFees(
    [
      { amount: '0.1', asset: 'USDT' },
      { amount: '0.002', asset: 'BNB' },
    ],
    'charge-positive',
  )
  expect('mixed currencies produce a breakdown', mixed, {
    feeBreakdown: [
      { asset: 'USDT', amount: '0.1' },
      { asset: 'BNB', amount: '0.002' },
    ],
  })
  expect('mixed currencies leave feePaid unset', mixed.feePaid, undefined)

  // 6) The sided form, for venues that name a side rather than a ticker.
  expect(
    'sided fee',
    normalizeSidedOrderFee('0.01', 'quote', 'charge-positive'),
    {
      feePaid: '0.01',
      feeSide: 'quote',
    },
  )
  expect(
    'sided fee omits a zero',
    normalizeSidedOrderFee('0', 'quote', 'charge-positive'),
    {},
  )
  expect(
    'sided charge-negative fee becomes the cost',
    normalizeSidedOrderFee('-2', 'base', 'charge-negative'),
    {
      feePaid: '2',
      feeSide: 'base',
    },
  )
  expect(
    'sided rebate is a negative cost',
    normalizeSidedOrderFee('-2', 'base', 'charge-positive'),
    { feePaid: '-2', feeSide: 'base' },
  )
  expect(
    'sided reported zero',
    normalizeSidedOrderFee('0', 'quote', 'charge-positive', {
      zero: 'reported',
    }),
    { feePaid: '0', feeSide: 'quote' },
  )

  // 7) Bitget spot `feeDetail`. Sent as a JSON STRING on the wire; mixes a
  //    currency-less `newFees` summary with the bookable currency-keyed entries.
  expect(
    'bitget feeDetail string, single currency',
    bitgetSpotFeeDetail(
      '{"newFees":{"c":0,"d":0,"deduction":false,"r":-0.113,"t":-0.113,"totalDeductionFee":0},"USDT":{"deduction":false,"feeCoinCode":"USDT","totalDeductionFee":0,"totalFee":-0.113}}',
    ),
    { feePaid: '0.113', feeAsset: 'USDT' },
  )
  expect(
    'bitget feeDetail already parsed',
    bitgetSpotFeeDetail({
      USDT: { deduction: false, feeCoinCode: 'USDT', totalFee: '-0.5' },
    }),
    { feePaid: '0.5', feeAsset: 'USDT' },
  )
  expect(
    'bitget BGB deduction keeps the legs apart',
    bitgetSpotFeeDetail({
      newFees: { t: -0.113 },
      BGB: { deduction: true, feeCoinCode: 'BGB', totalFee: '-0.05' },
      USDT: { deduction: false, feeCoinCode: 'USDT', totalFee: '-0.063' },
    }),
    {
      feeBreakdown: [
        { asset: 'BGB', amount: '0.05' },
        { asset: 'USDT', amount: '0.063' },
      ],
    },
  )
  expect(
    'bitget newFees alone is not bookable',
    bitgetSpotFeeDetail('{"newFees":{"t":-0.113}}'),
    {},
  )
  for (const [label, input] of [
    ['undefined', undefined],
    ['empty string', ''],
    ['malformed json', '{not json'],
    ['empty object', {}],
  ] as [string, any][]) {
    expect(
      `bitget feeDetail ${label} yields nothing`,
      bitgetSpotFeeDetail(input),
      {},
    )
  }
})
