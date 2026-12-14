process.env.NODE_ENV = 'testing'

/**
 * Aster signing (spec 431 §3.2, F2). Offline.
 *
 * The expected signatures were produced by ethers 6.17 `Wallet.signTypedData`
 * with the same domain/types the P0 probe client (`specs/assets/431/p0/
 * aster.js`) used for every signed call the live testnet and mainnet APIs
 * accepted. Matching them byte for byte is what proves this client signs the
 * way the venue verifies; the L1 live harness proves it end to end.
 */
import { describe, it } from 'mocha'
import assert from 'node:assert/strict'
import {
  AsterClient,
  asterAddressFromKey,
  asterQueryString,
  normalizeAsterPrivateKey,
  signAsterMessage,
  toChecksumAddress,
} from './asterClient'

// Well-known throwaway test key (ethers' docs vector). Never a real wallet.
const KEY = '0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318'
const KEY_ADDRESS = '0x2c7536E3605D9C16a7a3D7b1898e529396a65c23'
const USER = '0x63FaC9201494f0bd17B9892B9fae4d52fe3BD377'
const ORDER_QUERY = `symbol=BTCUSDT&side=BUY&type=LIMIT&timeInForce=GTC&quantity=0.001&price=50000&user=${USER}&signer=${KEY_ADDRESS}&nonce=1797260460600000`

describe('aster signing', () => {
  it('derives the agent address (EIP-55) from the key', () => {
    assert.equal(asterAddressFromKey(KEY), KEY_ADDRESS)
    assert.equal(toChecksumAddress(KEY_ADDRESS.toLowerCase()), KEY_ADDRESS)
  })

  it('reproduces ethers signTypedData on testnet chainId 714', async () => {
    assert.equal(
      await signAsterMessage(KEY, ORDER_QUERY, 714),
      '0xeb327cf5672c451f4584b72d24b34644aa35fc899c62b36de9b8d26f082e8fbe2f3276b10b0b20ed1d0818b5381899e709c3c986d8ed494cda61dc467291effe1c',
    )
  })

  it('reproduces ethers signTypedData on mainnet chainId 1666', async () => {
    assert.equal(
      await signAsterMessage(KEY, ORDER_QUERY, 1666),
      '0x693e22254121cb1eb387e7c50a0be64c6bec65a7cb350039432c2ad189865fcd2f2b38c541a9e9668b7b33c56ca97927dae943481d24314bdfe5a83219d026ef1b',
    )
  })

  it('signs the empty message and UTF-8 text the same way ethers does', async () => {
    assert.equal(
      await signAsterMessage(KEY, '', 714),
      '0x30eee402500c45484e3fb6f995ef94bcc9bc0d750ef01274bd60f5f6d4f28ba434e7d4b5cd49c197006b46e6c2de148217eaef80514f5b7690ec3cab9b31d05e1c',
    )
    assert.equal(
      await signAsterMessage(
        KEY,
        `user=${USER}&signer=${KEY_ADDRESS}&nonce=1&note=café`,
        714,
      ),
      '0xd5c617570379486c5bfd93f2a376d33a364b7170b447f9626c4fa11a1fcad6b20dd0d4a3a958e11782ba78d298ddcc0f95c0a637fb5a3eb9fe9b51509c5222de1c',
    )
  })

  it('normalizes a pasted key and refuses a non-key', () => {
    assert.equal(
      normalizeAsterPrivateKey(`  ${KEY.toUpperCase().replace('0X', '0X')}\n`),
      KEY,
    )
    assert.equal(normalizeAsterPrivateKey(KEY.slice(2)), KEY)
    assert.equal(normalizeAsterPrivateKey(KEY_ADDRESS), null)
    assert.equal(normalizeAsterPrivateKey('0x' + '0'.repeat(64)), null)
    assert.equal(normalizeAsterPrivateKey(''), null)
  })
})

describe('aster query string', () => {
  it('keeps insertion order, url-encodes values, drops absent ones', () => {
    assert.equal(
      asterQueryString({
        symbol: 'BTCUSDT',
        side: 'SELL',
        skip: undefined,
        none: null,
        batch: '[{"a":1}]',
        flag: false,
      }),
      'symbol=BTCUSDT&side=SELL&batch=%5B%7B%22a%22%3A1%7D%5D&flag=false',
    )
  })

  it('appends user, signer, nonce last and signs exactly the bytes sent', async () => {
    const client = new AsterClient({
      user: USER,
      agentKey: KEY,
      demo: true,
      nonce: async () => 1797260460600000,
    })
    assert.equal(client.signer, KEY_ADDRESS)
    const q = await client.signedQuery({
      symbol: 'BTCUSDT',
      side: 'BUY',
      type: 'LIMIT',
      timeInForce: 'GTC',
      quantity: '0.001',
      price: '50000',
    })
    const [body, sig] = q.split('&signature=')
    assert.equal(body, ORDER_QUERY)
    assert.equal(sig, await signAsterMessage(KEY, ORDER_QUERY, 714))
  })

  it('uses chainId 1666 and the mainnet host unless ASTERENV=demo', async () => {
    const main = new AsterClient({ user: USER, agentKey: KEY, demo: false })
    const test = new AsterClient({ user: USER, agentKey: KEY, demo: true })
    assert.equal(main.chainId, 1666)
    assert.equal(main.host, 'https://fapi.asterdex.com')
    assert.equal(test.chainId, 714)
    assert.equal(test.host, 'https://fapi.asterdex-testnet.com')
  })

  it('refuses to sign without a usable key', async () => {
    const client = new AsterClient({ user: USER, agentKey: 'nope', demo: true })
    assert.equal(client.canSign, false)
    await assert.rejects(client.signedQuery({}), /not a valid 32-byte hex key/)
  })
})
