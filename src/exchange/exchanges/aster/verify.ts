import { Futures, StatusEnum, VerifyResponse } from '../../types'
import AsterExchange from './index'
import { isAsterAddress, normalizeAsterPrivateKey } from './asterClient'
import { ASTER_NO_AGENT_REASON } from './errors'

export const ASTER_BAD_ADDRESS_REASON =
  'Enter your main Aster wallet address (0x followed by 40 hex characters) in the wallet field'

export const ASTER_BAD_KEY_REASON =
  'Enter the private key of the Aster API wallet (0x followed by 64 hex characters) in the secret field'

export const ASTER_MAIN_KEY_REASON =
  'The secret is the private key of the wallet you entered as the main wallet. Never paste your main wallet key here: create an API wallet on Aster (or connect through Gainium) and use its key'

export const ASTER_AGENT_NOT_FOR_WALLET_REASON = `${ASTER_NO_AGENT_REASON}. If you entered the API wallet's own address in the wallet field, enter your main wallet address instead`

/**
 * Accept an Aster connection only when the agent key can actually sign for
 * the wallet entered.
 *
 * `key` must be the user's MAIN wallet address and `secret` the API (agent)
 * wallet's private key. The check is a signed `GET /fapi/v3/balance`, chosen
 * on purpose: a REMOVED agent is still accepted on some endpoints for a while
 * (`GET agent`, `openOrders`) but refused on `balance` (`-1000 No agent
 * found`, F9), so a green answer here is a real one.
 *
 * The common onboarding mistake (Hyperliquid's too) is to enter the agent's
 * own address as the wallet. Aster then has no agent registered for that
 * "wallet" and answers `No agent found`, which comes back with the fix spelled
 * out. A wallet that has never deposited answers `-5050`, mapped to a plain
 * "deposit to Aster first".
 */
export const verifyAster = async (
  key: string,
  secret: string,
  code?: string,
): Promise<VerifyResponse> => {
  const wallet = `${key ?? ''}`.trim()
  if (!isAsterAddress(wallet)) {
    return { status: false, reason: ASTER_BAD_ADDRESS_REASON }
  }
  if (!normalizeAsterPrivateKey(secret)) {
    return { status: false, reason: ASTER_BAD_KEY_REASON }
  }
  const client = new AsterExchange(
    Futures.usdm,
    wallet,
    secret,
    undefined,
    undefined,
    undefined,
    undefined,
    code,
  )
  if (client.client.signer.toLowerCase() === wallet.toLowerCase()) {
    return { status: false, reason: ASTER_MAIN_KEY_REASON }
  }
  const balance = await client.getBalance()
  if (balance.status !== StatusEnum.ok) {
    return {
      status: false,
      reason:
        balance.reason === ASTER_NO_AGENT_REASON
          ? ASTER_AGENT_NOT_FOR_WALLET_REASON
          : balance.reason,
    }
  }
  const permissions = await client.getKeyPermissions().catch(() => undefined)
  return { status: true, reason: '', ...(permissions ? { permissions } : {}) }
}
