import { randomBytes } from 'node:crypto'

export const price = '20000' // 0.02 USDC
const base = 'https://www.blockchainiq.co/api/x402/v1/stablecoins/events'
const token = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
const merchant = '0x617dA9383fbA67e86137BC4924b8b7E400fB7C9e'
const network = 'eip155:8453'
const fields = [
  ['from', 'address'], ['to', 'address'], ['value', 'uint256'],
  ['validAfter', 'uint256'], ['validBefore', 'uint256'], ['nonce', 'bytes32']
].map(([name, type]) => ({ name, type }))

/** `spent` is true when a signed payment left this process, whatever happened next. */
export class PaymentError extends Error {
  constructor(message, spent, transaction) {
    super(message)
    this.name = 'PaymentError'
    this.spent = spent
    this.transaction = transaction
  }
}

/** The longest window the API sells in one call: 90 days, blacklistings and reversals only. */
export function recordUrl(now = Date.now()) {
  const since = new Date(now - 89 * 86400000).toISOString().slice(0, 10)
  return `${base}?type=blacklist&since=${since}`
}

function decode(response, name) {
  const value = response.headers.get(name)
  if (!value || value.length > 65536) throw Error('Missing or oversized header')
  return JSON.parse(Buffer.from(value, 'base64').toString('utf8'))
}

function select(q, url) {
  if (q.x402Version !== 2 || q.resource?.url !== url) throw Error('Wrong resource')
  const options = q.accepts.filter(p => p.network === network)
  const p = options[0]
  if (options.length !== 1 || p.scheme !== 'exact' || p.amount !== price ||
      p.asset.toLowerCase() !== token.toLowerCase() || p.payTo.toLowerCase() !== merchant.toLowerCase() ||
      !Number.isInteger(p.maxTimeoutSeconds) || p.maxTimeoutSeconds < 90 ||
      p.extra?.name !== 'USD Coin' || p.extra.version !== '2' ||
      Object.keys(p.extra).some(k => !['name', 'version'].includes(k)))
    throw Error('Unapproved payment terms')
  return p
}

const get = (request, url, headers) => request(url, {
  method: 'GET', redirect: 'error', signal: AbortSignal.timeout(30000), headers
})

/** Checks the live 402 against the pinned terms. Signs nothing. */
export async function quote(url = recordUrl(), request = fetch) {
  const r = await get(request, url, {})
  if (r.status !== 402) throw Error('Expected HTTP 402, got ' + r.status)
  const q = decode(r, 'payment-required')
  await r.body?.cancel()
  return { resource: q.resource, accepted: select(q, url) }
}

/** One purchase, one signature, no retry. `account` is a viem account for a small Base wallet. */
export async function buyRecord(account, request = fetch, now = Date.now()) {
  const url = recordUrl(now)
  let terms
  try {
    terms = await quote(url, request)
  } catch (e) {
    throw new PaymentError('Stopped before payment: ' + e.message, false)
  }
  const t = Math.floor(now / 1000)
  const authorization = {
    from: account.address, to: merchant, value: price,
    validAfter: String(t - 5), validBefore: String(t + 90),
    nonce: '0x' + randomBytes(32).toString('hex')
  }
  let signature
  try {
    signature = await account.signTypedData({
      domain: { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: token },
      types: { TransferWithAuthorization: fields },
      primaryType: 'TransferWithAuthorization', message: authorization
    })
  } catch {
    throw new PaymentError('Stopped before payment: the signer refused', false)
  }
  let transaction
  try {
    const payload = { x402Version: 2, ...terms, payload: { authorization, signature } }
    const r = await get(request, url, { 'PAYMENT-SIGNATURE': Buffer.from(JSON.stringify(payload)).toString('base64') })
    const receipt = decode(r, 'payment-response')
    if (/^0x[0-9a-f]{64}$/i.test(receipt.transaction)) transaction = receipt.transaction
    if (!receipt.success || receipt.network !== network || !transaction ||
        (receipt.payer && receipt.payer.toLowerCase() !== account.address.toLowerCase())) throw Error('Unexpected receipt')
    if (r.status !== 200) throw Error('HTTP ' + r.status + ' after payment')
    return { transaction, body: await r.json() }
  } catch (e) {
    throw new PaymentError(`Payment may have settled (${e.message}). Check the wallet on Base before buying again.`, true, transaction)
  }
}
