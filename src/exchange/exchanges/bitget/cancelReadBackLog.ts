import { Logger } from '@nestjs/common'
import { type BaseReturn, type CommonOrder, StatusEnum } from '../../types'

/**
 * Diagnostic only (spec 068): Bitget accepted a cancel, but the order read back
 * right after it is still open. Records what Bitget answered, which the caller
 * never sees because it gets the read-back alone.
 *
 * Never throws: inside a cancel's `.then` a throw reaches `handleBitgetErrors`,
 * which can send the cancel again. Fields are picked one by one so nothing a
 * transport staples onto a reply (headers, signed config) can be logged.
 */
export const logCancelReadBackOpen = (
  endpoint: string,
  sent: {
    symbol: string
    productType?: string
    category?: string
    orderId?: string
    clientOid?: string
  },
  reply: {
    code?: string
    msg?: string
    requestTime?: number
    data?: { orderId?: string; clientOid?: string }
  },
  repliedAt: number,
  readBack: BaseReturn<CommonOrder>,
): void => {
  try {
    if (
      readBack.status !== StatusEnum.ok ||
      !['NEW', 'PARTIALLY_FILLED'].includes(readBack.data.status)
    ) {
      return
    }
    const line = {
      symbol: sent.symbol,
      endpoint,
      sent: {
        // Unified accounts are asked by category; no symbol is sent.
        symbol: sent.category ? undefined : sent.symbol,
        productType: sent.productType,
        category: sent.category,
        orderId: sent.orderId,
        clientOid: sent.clientOid,
      },
      reply: {
        code: reply?.code,
        msg: reply?.msg,
        requestTime: reply?.requestTime,
        orderId: reply?.data?.orderId,
        clientOid: reply?.data?.clientOid,
      },
      readBack: {
        orderId: readBack.data.orderId,
        status: readBack.data.status,
        executedQty: readBack.data.executedQty,
      },
      // To the read-back's result, so it includes any rate-limit wait.
      readBackAfterMs: Date.now() - repliedAt,
    }
    Logger.warn(
      `Bitget cancel accepted but order reads back open ${JSON.stringify(line)}`,
    )
  } catch {
    // A diagnostic must not affect the cancel.
  }
}
