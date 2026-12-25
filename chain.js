import { chains } from './landing.js'

export const publicRpc = {
  ethereum: 'https://ethereum-rpc.publicnode.com',
  base: 'https://mainnet.base.org',
  arbitrum: 'https://arb1.arbitrum.io/rpc'
}

const PAUSED = '0x5c975abb' // paused()
const IS_BLACKLISTED = '0xfe575a87' // isBlacklisted(address)

function flag(hex) {
  if (/^0x0{64}$/.test(hex)) return false
  if (/^0x0{63}1$/.test(hex)) return true
  throw Error('Unexpected contract answer')
}

/**
 * Free reads of the destination USDC contract. Returns { paused, frozen }, or null when the
 * answer can't be trusted. Null leads to HOLD, never to LAND.
 */
export function chainReader(rpc = publicRpc, request = fetch) {
  return async function read(chain, address) {
    const call = async (method, params) => {
      const r = await request(rpc[chain], {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
      })
      const d = await r.json()
      if (!r.ok || d.error || typeof d.result !== 'string') throw Error('RPC failed')
      return d.result
    }
    try {
      const { id, usdc } = chains[chain]
      if (parseInt(await call('eth_chainId', []), 16) !== id) return null
      const data = IS_BLACKLISTED + address.slice(2).toLowerCase().padStart(64, '0')
      const [paused, frozen] = await Promise.all([
        call('eth_call', [{ to: usdc, data: PAUSED }, 'latest']),
        call('eth_call', [{ to: usdc, data }, 'latest'])
      ])
      return { paused: flag(paused), frozen: flag(frozen) }
    } catch {
      return null
    }
  }
}
