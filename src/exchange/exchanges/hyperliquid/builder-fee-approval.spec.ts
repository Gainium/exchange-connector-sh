process.env.NODE_ENV = 'testing'

/**
 * Does a wallet's `maxBuilderFee` answer (tenths of a basis point) qualify the
 * connection for the builder-fee free tier? Hyperliquid accepts an order whose
 * builder fee is at or below the approved maximum, so anything at or above
 * the fee this leg's orders carry qualifies: perps orders carry 45, spot 70.
 * The check used to demand exactly 70 on both legs, refusing a wallet that
 * approved a higher cap.
 *
 * Offline: pure.
 */
import { describe, it } from 'mocha'
import assert from 'node:assert/strict'
import HyperliquidExchange from './index'

const covers = HyperliquidExchange.approvalCoversBuilderFee

describe('Hyperliquid — builder-fee approval covers our fee', () => {
  it('the fee our dashboard approves (0.07%) covers both legs', () => {
    assert.equal(covers(70, false), true)
    assert.equal(covers(70, true), true)
  })

  it('a higher approved cap qualifies', () => {
    assert.equal(covers(100, false), true)
    assert.equal(covers(100, true), true)
  })

  it('an approval between the perps and spot fee covers perps only', () => {
    assert.equal(covers(45, true), true)
    assert.equal(covers(45, false), false)
  })

  it('a revoked (0) or lowered approval does not', () => {
    assert.equal(covers(0, true), false)
    assert.equal(covers(44, true), false)
    assert.equal(covers(69, false), false)
  })

  it('an unreadable answer does not', () => {
    for (const v of [null, undefined, '', 'x', NaN]) {
      assert.equal(covers(v, true), false, `${v}`)
    }
  })

  it('stays in step with the fee openOrder attaches', () => {
    assert.equal(
      Math.round(HyperliquidExchange.FUTURES_BUILDER_FEE * 100000),
      45,
    )
    assert.equal(Math.round(HyperliquidExchange.SPOT_BUILDER_FEE * 100000), 70)
  })

  it("explains the refusal, keeping Hyperliquid's words first", () => {
    const r = HyperliquidExchange.explainOrderError(
      'Builder fee has not been approved.',
    )
    assert.ok(r.startsWith('Builder fee has not been approved.'))
    assert.match(r, /Approve it again from Exchanges/)
    assert.equal(
      HyperliquidExchange.explainOrderError('Order has invalid size.'),
      'Order has invalid size.',
    )
  })
})
