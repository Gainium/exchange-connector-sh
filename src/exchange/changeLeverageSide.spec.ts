process.env.NODE_ENV = 'testing'

/**
 * Spec 078 §4.1 — `POST /leverage` hands its optional side to the venue class.
 * Run: `npm test`.
 */
import { describe, it } from 'mocha'
import { deepStrictEqual } from 'assert'
import { PositionSide } from './types'
import { ExchangeService } from './exchange.service'

describe('service — leverage side (spec 078)', () => {
  for (const side of [undefined, PositionSide.SHORT]) {
    it(`§4.1 passes ${side}`, async () => {
      const service = Object.create(ExchangeService.prototype) as any
      let got: unknown[] = []
      service.getExchange = () => ({
        futures_changeLeverage: async (...args: unknown[]) => {
          got = args
        },
      })
      await service.futures_changeLeverage(
        { symbol: 'BTCUSDT', leverage: 11, ...(side ? { side } : {}) },
        {},
      )
      deepStrictEqual(got, ['BTCUSDT', 11, side])
    })
  }
})
