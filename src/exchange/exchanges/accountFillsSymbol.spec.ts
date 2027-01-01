import { strict as assert } from 'assert'
import { refusesSymbol } from './accountFillsSymbol'

describe('spec 085 §1.4 §1.5 — a refused symbol', () => {
  for (const [message, expected] of [
    ['params error: symbol invalid', true],
    ['This contract is not live', true],
    ['Parameter ETHUSDT does not exist', true],
    [
      'invalid request, please check your timestamp and recv_window param',
      false,
    ],
    ['Request timestamp expired', false],
    ['Too many visits', false],
    ['API key is invalid.', false],
    [undefined, false],
  ] as const) {
    it(`${message} → ${expected}`, () => {
      assert.equal(refusesSymbol(message), expected)
    })
  }
})
