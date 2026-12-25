// Made-up addresses and events in the shape the API returns.
const address = n => '0x' + String(n).repeat(40)
const tx = n => '0x' + String(n).repeat(64)

export const now = Date.parse('2026-12-24T10:00:00Z')

const row = (chain, event, subject, time, block, token = 'USDC') => ({
  chain, token, type: 'blacklist', event, block, logIndex: 0, time, day: time.slice(0, 10),
  tx: tx(block % 10), blockHash: tx(0), subject, previous: null, allowance: null
})

const events = [
  row('ethereum', 'Blacklisted', address(2), '2026-12-23T15:00:00.000Z', 24080002),
  row('base', 'Blacklisted', address(3), '2026-12-20T18:30:00.000Z', 39800003),
  row('ethereum', 'Blacklisted', address(3), '2026-12-20T15:00:00.000Z', 24060003),
  row('arbitrum', 'UnBlacklisted', address(4), '2026-12-10T12:00:00.000Z', 410000004),
  row('arbitrum', 'Blacklisted', address(4), '2026-11-10T12:00:00.000Z', 400000004)
]

export const body = {
  source: 'Blockchain IQ', count: events.length, gapCount: 0,
  data: { since: '2026-09-26', until: '2026-12-23', filters: { chain: null, token: null, type: 'blacklist' }, events, nextCursor: null, gaps: [] }
}

export const transfers = [
  { chain: 'base', to: address(1), amount: '120.50' },
  { chain: 'base', to: address(2), amount: '900' },
  { chain: 'base', to: address(3), amount: '40' },
  { chain: 'arbitrum', to: address(4), amount: '75.25' }
]

export const readChain = async (chain, to) => ({ paused: false, frozen: chain === 'base' && to === address(3) })
