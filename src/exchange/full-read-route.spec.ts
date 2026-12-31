process.env.NODE_ENV = 'testing'

/**
 * Spec 082 §4.4 — `full` reaches the adapter from the query and the body, and
 * an adapter without a full read answers with its plain one.
 * Run: `npm test`.
 */
import { describe, it } from 'mocha'
import { strict as assert } from 'assert'
import { ExchangeController } from './exchange.controller'
import { ExchangeService } from './exchange.service'
import AbstractExchange from './abstractExchange'

const setup = () => {
  const calls: any[][] = []
  // Only the two plain reads, as every adapter but one has them.
  const adapter = Object.create(AbstractExchange.prototype)
  adapter.getAllOpenOrders = async (...a: any[]) => calls.push(['orders', ...a])
  adapter.futures_getPositions = async (...a: any[]) =>
    calls.push(['positions', ...a])
  const service = Object.create(ExchangeService.prototype)
  service.getExchange = () => adapter
  const controller = new ExchangeController(service) as any
  return { calls, adapter, controller }
}

describe('spec 082 §4.4 — full read over HTTP', () => {
  it('full=true picks the full read', async () => {
    const { calls, adapter, controller } = setup()
    adapter.getAllOpenOrdersFull = async (...a: any[]) =>
      calls.push(['ordersFull', ...a])
    adapter.futures_getPositionsFull = async (...a: any[]) =>
      calls.push(['positionsFull', ...a])
    await controller.getAllOpenOrders({}, 'A-B', 'true', 'true')
    await controller.getPositions({ symbol: 'A-B', full: true }, {})
    await controller.getAllOpenOrders({}, 'A-B', 'true')
    await controller.getAllOpenOrders({}, 'A-B', 'true', 'false')
    await controller.getPositions({ symbol: 'A-B' }, {})
    assert.deepEqual(calls, [
      ['ordersFull', 'A-B', 'true'],
      ['positionsFull', 'A-B'],
      ['orders', 'A-B', 'true'],
      ['orders', 'A-B', 'true'],
      ['positions', 'A-B'],
    ])
  })

  it('an adapter without one answers with its plain read, no extra argument', async () => {
    const { calls, controller } = setup()
    await controller.getAllOpenOrders({}, 'A-B', 'true', 'true')
    await controller.getPositions({ symbol: 'A-B', full: true }, {})
    assert.deepEqual(calls, [
      ['orders', 'A-B', 'true'],
      ['positions', 'A-B'],
    ])
  })
})
