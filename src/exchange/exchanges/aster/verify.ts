import {
  ExchangeEnum,
  Futures,
  StatusEnum,
  TradeTypeEnum,
  VerifyResponse,
} from '../../types'
import AsterExchange from './index'
import { isAsterAddress, normalizeAsterPrivateKey } from './asterClient'
import { ASTER_NO_AGENT_REASON } from './errors'
import AsterSpotExchange from './spot'

export const ASTER_BAD_ADDRESS_REASON =
  'Enter your main Aster wallet address (0x followed by 40 hex characters) in the wallet field'

export const ASTER_BAD_KEY_REASON =
  'Enter the private key of the Aster API wallet (0x followed by 64 hex characters) in the secret field'

export const ASTER_MAIN_KEY_REASON =
  'The secret is the private key of the wallet you entered as the main wallet. Never paste your main wallet key here: create an API wallet on Aster (or connect through Gainium) and use its key'

export const ASTER_SPOT_NOT_ALLOWED_REASON =
  'This Aster API wallet cannot trade spot. Reconnect Aster in Gainium to approve an API wallet with spot trading'

export const ASTER_AGENT_NOT_LISTED_REASON = `${ASTER_NO_AGENT_REASON}. This API wallet is not in the agent list of the wallet entered`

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
 *
 * Spot (`market = 'spot'`) reads the spot account instead, and then requires
 * the agent's own `canSpotTrade` flag from the agent list: Aster lets an
 * agent without it read spot, so only the flag says it can trade.
 */
/**
 * Which Aster API a key is verified on. main-app verifies each leg of a
 * combined "spot & futures" connection with provider `aster` and the leg's
 * trade type (as for Hyperliquid and Kraken), so the trade type decides; the
 * perps provider id is always futures.
 */
export const asterVerifyMarket = (
  provider: ExchangeEnum,
  tradeType?: TradeTypeEnum,
): 'spot' | 'futures' =>
  tradeType === TradeTypeEnum.futures || provider === ExchangeEnum.asterUsdm
    ? 'futures'
    : 'spot'

export const verifyAster = async (
  key: string,
  secret: string,
  code?: string,
  market: 'futures' | 'spot' = 'futures',
): Promise<VerifyResponse> => {
  const wallet = `${key ?? ''}`.trim()
  if (!isAsterAddress(wallet)) {
    return { status: false, reason: ASTER_BAD_ADDRESS_REASON }
  }
  if (!normalizeAsterPrivateKey(secret)) {
    return { status: false, reason: ASTER_BAD_KEY_REASON }
  }
  const Adapter = market === 'spot' ? AsterSpotExchange : AsterExchange
  const client = new Adapter(
    market === 'spot' ? Futures.null : Futures.usdm,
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
  if (market === 'spot') {
    // An agent approved without `canSpotTrade` READS the spot account fine and
    // is refused only when it trades (-2015), so the read above proves
    // nothing about trading: the agent's own flag decides.
    const agents = await client.getAgents()
    if (agents.status !== StatusEnum.ok) {
      return { status: false, reason: agents.reason }
    }
    const me = agents.data.find(
      (a) =>
        `${a.agentAddress}`.toLowerCase() ===
        client.client.signer.toLowerCase(),
    )
    if (!me) {
      return { status: false, reason: ASTER_AGENT_NOT_LISTED_REASON }
    }
    if (!me.canSpotTrade) {
      return { status: false, reason: ASTER_SPOT_NOT_ALLOWED_REASON }
    }
  }
  const permissions = await client.getKeyPermissions().catch(() => undefined)
  return { status: true, reason: '', ...(permissions ? { permissions } : {}) }
}
