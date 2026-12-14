import { keccak_256 } from '@noble/hashes/sha3'
import * as secp from '@noble/secp256k1'
import { getAsterNonce } from './nonce'

/**
 * Minimal signing client for Aster v3: futures (`/fapi/v3/*`) and spot
 * (`/api/v3/*` on the spot host). Both legs use the same agent signature and
 * the same nonce source, so one agent has ONE nonce floor across both.
 *
 * Aster has no HMAC keys. Every signed call is authorised by an AGENT wallet
 * (an "API wallet") that the user's main wallet approved once with
 * `approveAgent`. A signed call carries three extra params, in this order, at
 * the END of the query string:
 *
 *   user   = the main wallet address (whose account is traded)
 *   signer = the agent wallet address (derived here from the agent key)
 *   nonce  = microseconds, unique per agent across every process (./nonce.ts)
 *
 * and then `&signature=0x…`, an EIP-712 signature by the agent key over the
 * EXACT url-encoded query string as the single field of
 * `Message{ msg: string }`, domain `AsterSignTransaction` v1, chainId 1666
 * (mainnet) / 714 (testnet), zero verifyingContract.
 *
 * The bytes signed are the bytes sent: the query string is built once and the
 * same string is both hashed and put on the wire. Re-encoding it anywhere in
 * between (a URLSearchParams round-trip, a param re-order) breaks the
 * signature, so nothing here does.
 */

export const ASTER_MAINNET_HOST = 'https://fapi.asterdex.com'
export const ASTER_TESTNET_HOST = 'https://fapi.asterdex-testnet.com'
/** Spot REST (`/api/v3/*`). Same agent signature, same nonce rules. */
export const ASTER_SPOT_MAINNET_HOST = 'https://sapi.asterdex.com'
export const ASTER_SPOT_TESTNET_HOST = 'https://sapi.asterdex-testnet.com'

/** Which Aster REST host a client talks to. */
export type AsterMarket = 'futures' | 'spot'
export const ASTER_MAINNET_CHAIN_ID = 1666
export const ASTER_TESTNET_CHAIN_ID = 714

/** Testnet iff `ASTERENV=demo`, mirroring Hyperliquid's `HYPERLIQUIDENV`. */
export const isAsterDemo = () => process.env.ASTERENV === 'demo'

export const asterHost = (
  demo = isAsterDemo(),
  market: AsterMarket = 'futures',
) =>
  market === 'spot'
    ? demo
      ? ASTER_SPOT_TESTNET_HOST
      : ASTER_SPOT_MAINNET_HOST
    : demo
      ? ASTER_TESTNET_HOST
      : ASTER_MAINNET_HOST

export const asterChainId = (demo = isAsterDemo()) =>
  demo ? ASTER_TESTNET_CHAIN_ID : ASTER_MAINNET_CHAIN_ID

const enc = new TextEncoder()

const hexToBytes = (hex: string): Uint8Array => {
  const h = hex.startsWith('0x') ? hex.slice(2) : hex
  if (h.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(h)) {
    throw new Error('Invalid hex')
  }
  const out = new Uint8Array(h.length / 2)
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

const bytesToHex = (b: Uint8Array): string =>
  Array.from(b)
    .map((x) => x.toString(16).padStart(2, '0'))
    .join('')

const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0))
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}

const uint256 = (n: number | bigint): Uint8Array =>
  hexToBytes(BigInt(n).toString(16).padStart(64, '0'))

const EIP712_DOMAIN_TYPEHASH = keccak_256(
  enc.encode(
    'EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)',
  ),
)
const MESSAGE_TYPEHASH = keccak_256(enc.encode('Message(string msg)'))

const domainSeparator = (chainId: number): Uint8Array =>
  keccak_256(
    concat(
      EIP712_DOMAIN_TYPEHASH,
      keccak_256(enc.encode('AsterSignTransaction')),
      keccak_256(enc.encode('1')),
      uint256(chainId),
      new Uint8Array(32), // address(0), left-padded to 32 bytes
    ),
  )

/** The EIP-712 digest of `Message{msg}` for the Aster domain on `chainId`. */
export const asterMessageDigest = (msg: string, chainId: number): Uint8Array =>
  keccak_256(
    concat(
      new Uint8Array([0x19, 0x01]),
      domainSeparator(chainId),
      keccak_256(concat(MESSAGE_TYPEHASH, keccak_256(enc.encode(msg)))),
    ),
  )

/**
 * A raw 32-byte secp256k1 key as `0x` + 64 lowercase hex, or null when the
 * input is not one. Whitespace (a password manager's trailing newline) and an
 * uppercase `0X` are forgiven; anything else is not a key.
 */
export const normalizeAsterPrivateKey = (key?: string): string | null => {
  const k = `${key ?? ''}`.trim().replace(/^0x/i, '')
  if (!/^[0-9a-fA-F]{64}$/.test(k)) {
    return null
  }
  const lower = `0x${k.toLowerCase()}`
  return secp.utils.isValidPrivateKey(hexToBytes(lower)) ? lower : null
}

export const isAsterAddress = (a?: string): boolean =>
  /^0x[0-9a-fA-F]{40}$/.test(`${a ?? ''}`.trim())

/** EIP-55 checksummed form of a 20-byte address. */
export const toChecksumAddress = (address: string): string => {
  const a = address.toLowerCase().replace(/^0x/, '')
  const hash = bytesToHex(keccak_256(enc.encode(a)))
  let out = '0x'
  for (let i = 0; i < a.length; i++) {
    out += parseInt(hash[i], 16) >= 8 ? a[i].toUpperCase() : a[i]
  }
  return out
}

/** The (checksummed) address a private key signs as. */
export const asterAddressFromKey = (privateKey: string): string => {
  const pub = secp.getPublicKey(hexToBytes(privateKey), false) // 0x04 || X || Y
  const addr = keccak_256(pub.slice(1)).slice(-20)
  return toChecksumAddress(`0x${bytesToHex(addr)}`)
}

/**
 * Sign `msg` as Aster's `Message{msg}` typed data. Output is the usual
 * 65-byte `r || s || v` hex with `v` = 27/28, byte-identical to ethers'
 * `Wallet.signTypedData` (RFC 6979 deterministic `k`, low-s).
 */
export const signAsterMessage = async (
  privateKey: string,
  msg: string,
  chainId: number,
): Promise<string> => {
  const sig = await secp.signAsync(
    asterMessageDigest(msg, chainId),
    hexToBytes(privateKey),
  )
  return `0x${sig.r.toString(16).padStart(64, '0')}${sig.s
    .toString(16)
    .padStart(64, '0')}${(sig.recovery + 27).toString(16).padStart(2, '0')}`
}

export type AsterParamValue = string | number | boolean | undefined | null
export type AsterParams = Record<string, AsterParamValue>

/**
 * `k=v&k=v` in the params' own insertion order, values url-encoded, absent
 * values dropped. The order IS the signed byte order, so callers list params
 * in the order they want them on the wire.
 */
export const asterQueryString = (params: AsterParams): string =>
  Object.keys(params)
    .filter((k) => params[k] !== undefined && params[k] !== null)
    .map((k) => `${k}=${encodeURIComponent(String(params[k]))}`)
    .join('&')

/** A refusal from Aster's API (`{code,msg}` body) or its HTTP layer. */
export class AsterError extends Error {
  /** Aster's own code (`-2019`…), or the HTTP status when the body had none. */
  code: number
  /** HTTP status of the response, 0 for a transport failure. */
  httpStatus: number
  /** The venue's own message, untouched. */
  venueMessage: string
  /** `Retry-After` of a 429/418 answer, ms, when the venue sent one. */
  retryAfterMs?: number
  constructor(
    message: string,
    code: number,
    httpStatus: number,
    retryAfterMs?: number,
  ) {
    super(message)
    this.code = code
    this.httpStatus = httpStatus
    this.venueMessage = message
    this.retryAfterMs = retryAfterMs
  }
}

/**
 * Per-request deadline. Below the balancer's 10 s, so a slow venue answer
 * comes back to us as a timeout we can classify (and, for a placement, look
 * up) rather than the balancer giving up on the whole call. A placement that
 * timed out may still have reached the book: it is AMBIGUOUS, never "not
 * placed".
 */
export const ASTER_REQUEST_TIMEOUT_MS = 8_000

/** `Retry-After` header → ms (seconds or an HTTP date). */
export const parseRetryAfter = (v: string | undefined, now = Date.now()) => {
  if (!v) return undefined
  const secs = Number(v)
  if (Number.isFinite(secs) && secs >= 0) return secs * 1000
  const at = Date.parse(v)
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined
}

export type AsterHttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE'

export type AsterResponse<T> = {
  data: T
  headers: Record<string, string>
}

type FetchLike = (
  url: string,
  init: {
    method: string
    headers: Record<string, string>
    signal?: AbortSignal
  },
) => Promise<{
  status: number
  text: () => Promise<string>
  headers: { forEach: (cb: (value: string, key: string) => void) => void }
}>

export type AsterClientOptions = {
  /** Main wallet address (the account traded). */
  user?: string
  /** Agent private key. Never logged, never returned. */
  agentKey?: string
  demo?: boolean
  /** `futures` (fapi, default) or `spot` (sapi). */
  market?: AsterMarket
  /** Injection points for tests. */
  fetchImpl?: FetchLike
  nonce?: (signer: string) => Promise<number>
}

export class AsterClient {
  readonly host: string
  readonly chainId: number
  readonly user: string
  /** Derived from the agent key; '' when no usable key was given. */
  readonly signer: string
  private readonly agentKey: string | null
  fetchImpl: FetchLike
  nonce: (signer: string) => Promise<number>
  timeoutMs = ASTER_REQUEST_TIMEOUT_MS

  constructor(opts: AsterClientOptions = {}) {
    const demo = opts.demo ?? isAsterDemo()
    this.host = asterHost(demo, opts.market ?? 'futures')
    this.chainId = asterChainId(demo)
    this.user = `${opts.user ?? ''}`.trim()
    this.agentKey = normalizeAsterPrivateKey(opts.agentKey)
    this.signer = this.agentKey ? asterAddressFromKey(this.agentKey) : ''
    this.fetchImpl =
      opts.fetchImpl ??
      ((url, init) => fetch(url, init) as ReturnType<FetchLike>)
    this.nonce = opts.nonce ?? getAsterNonce
  }

  get canSign() {
    return !!this.agentKey
  }

  /**
   * The exact query string a signed call sends, minus the signature: the
   * call's own params, then `user`, `signer`, `nonce`.
   */
  async signedQuery(params: AsterParams): Promise<string> {
    if (!this.agentKey) {
      throw new AsterError(
        'Aster: the API wallet private key is not a valid 32-byte hex key',
        -1,
        0,
      )
    }
    const nonce = await this.nonce(this.signer)
    const q = asterQueryString({
      ...params,
      user: this.user,
      signer: this.signer,
      nonce,
    })
    const signature = await signAsterMessage(this.agentKey, q, this.chainId)
    return `${q}&signature=${signature}`
  }

  async publicRequest<T>(
    path: string,
    params: AsterParams = {},
  ): Promise<AsterResponse<T>> {
    const q = asterQueryString(params)
    return this.send<T>('GET', `${this.host}${path}${q ? `?${q}` : ''}`)
  }

  async signedRequest<T>(
    method: AsterHttpMethod,
    path: string,
    params: AsterParams = {},
  ): Promise<AsterResponse<T>> {
    const q = await this.signedQuery(params)
    return this.send<T>(method, `${this.host}${path}?${q}`)
  }

  private async send<T>(
    method: AsterHttpMethod,
    url: string,
  ): Promise<AsterResponse<T>> {
    // A form content-type on a GET makes Aster answer 500 (research notes);
    // signed POST/DELETE carry their params in the query string, as the
    // probe client that was verified live did.
    const headers: Record<string, string> = { 'User-Agent': 'gainium' }
    if (method !== 'GET') {
      headers['Content-Type'] = 'application/x-www-form-urlencoded'
    }
    const transportError = (e: unknown) => {
      const name = (e as Error)?.name
      // The words "timeout" / "fetch failed" are what main-app reads as
      // "outcome unknown" (utils/exchange.ts AMBIGUOUS_ORDER_FAILURE_MARKERS).
      return name === 'TimeoutError' || name === 'AbortError'
        ? new AsterError(
            `Aster: request timeout after ${this.timeoutMs} ms, no answer`,
            0,
            0,
          )
        : new AsterError(
            `Aster: fetch failed ${(e as Error)?.message ?? e}`,
            0,
            0,
          )
    }
    const signal = AbortSignal.timeout(this.timeoutMs)
    let res: Awaited<ReturnType<FetchLike>>
    let text: string
    try {
      res = await this.fetchImpl(url, { method, headers, signal })
      text = await res.text()
    } catch (e) {
      throw transportError(e)
    }
    let body: unknown = text
    try {
      body = text === '' ? null : JSON.parse(text)
    } catch {
      body = text
    }
    const out: Record<string, string> = {}
    res.headers?.forEach?.((v, k) => {
      out[k.toLowerCase()] = v
    })
    const b = body as { code?: unknown; msg?: unknown } | null
    const hasVenueError =
      b &&
      typeof b === 'object' &&
      !Array.isArray(b) &&
      typeof b.code === 'number' &&
      b.code !== 200 &&
      typeof b.msg === 'string'
    if (res.status >= 400 || hasVenueError) {
      const retryAfterMs = parseRetryAfter(out['retry-after'])
      if (hasVenueError) {
        throw new AsterError(
          `${b.msg}`,
          b.code as number,
          res.status,
          retryAfterMs,
        )
      }
      throw new AsterError(
        `Aster HTTP ${res.status}${
          typeof body === 'string' && body ? `: ${body.slice(0, 200)}` : ''
        }`,
        res.status,
        res.status,
        retryAfterMs,
      )
    }
    return { data: body as T, headers: out }
  }
}
