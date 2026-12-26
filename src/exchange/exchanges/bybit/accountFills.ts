import type { AccountFill } from '../../types'

/** The fields of one `/v5/execution/list` row this mapping reads. */
export type BybitExecution = {
  execId: string
  orderId: string
  orderLinkId?: string
  symbol: string
  side: string
  execPrice: string
  execQty: string
  execTime: string
  execType: string
  execFee?: string
}

/**
 * Executions that move a position. `Funding` rows carry a quantity and the
 * mark price but trade nothing, and `MovePosition`/… are not fills a deal can
 * be priced from.
 */
const FILL_EXEC_TYPES = ['Trade', 'BustTrade', 'AdlTrade']

/**
 * Spec 076. The executions that end a position because its contract expired or
 * was delisted: `Delivery` on both categories, `Settle` on inverse only. On
 * linear, `Settle` is the periodic session settlement of USDC perpetuals: the
 * position stays open.
 */
const isSettlement = (execType: string, linear: boolean): boolean =>
  execType === 'Delivery' || (execType === 'Settle' && !linear)

/** Is this execution one that moved the position? */
export const isBybitFill = (execType: string, linear: boolean): boolean =>
  FILL_EXEC_TYPES.includes(execType) || isSettlement(execType, linear)

/**
 * Bybit names a forced close `BustTrade` (takeover liquidation) and
 * `AdlTrade` (auto-deleveraging). They are reported in the vocabulary the
 * other fill venues use (`liquidation`, Kraken's `unwindCounterparty`) so a
 * consumer that recognises a forced close on those venues recognises it here
 * without a Bybit-specific case. A settlement is reported as Binance's is
 * (spec 076). Every other type passes through as sent.
 */
export const bybitFillType = (execType: string, linear: boolean): string =>
  execType === 'BustTrade'
    ? 'liquidation'
    : execType === 'AdlTrade'
      ? 'unwindCounterparty'
      : isSettlement(execType, linear)
        ? 'settlement'
        : execType

/**
 * Fee in the quote coin, positive. A linear contract settles (and charges) in
 * its quote coin; an inverse one charges in the base coin, which a caller
 * pricing in the quote coin cannot add, so it gets none. A negative fee is a
 * maker rebate — dropped rather than handed over for a caller to read as a
 * cost.
 */
const quoteFee = (e: BybitExecution, linear: boolean): string | undefined => {
  if (!linear) {
    return undefined
  }
  const v = +`${e.execFee ?? ''}`
  if (`${e.execFee ?? ''}` === '' || !Number.isFinite(v) || v < 0) {
    return undefined
  }
  return `${v}`
}

export const bybitExecutionToAccountFill = (
  e: BybitExecution,
  linear: boolean,
): AccountFill => {
  const fee = quoteFee(e, linear)
  return {
    fillId: `${e.execId}`,
    orderId: `${e.orderId}`,
    clientOrderId: `${e.orderLinkId ?? ''}`,
    symbol: `${e.symbol ?? ''}`.toUpperCase(),
    side: `${e.side}`.toLowerCase() === 'sell' ? 'SELL' : 'BUY',
    price: `${e.execPrice}`,
    quantity: `${e.execQty}`,
    timestamp: +e.execTime,
    fillType: bybitFillType(`${e.execType}`, linear),
    ...(fee !== undefined ? { fee } : {}),
  }
}
