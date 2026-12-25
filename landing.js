// Pure rules. No network, no keys, no clock of its own.

export const chains = {
  ethereum: { id: 1, usdc: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48' },
  base: { id: 8453, usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' },
  arbitrum: { id: 42161, usdc: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831' }
}

const ADDRESS = /^0x[0-9a-f]{40}$/i
const DAY = 86400000

/** "12.5" -> 12500000n. Amounts never pass through a float. */
export function toUnits(amount) {
  const m = /^(\d{1,15})(?:\.(\d{1,6}))?$/.exec(amount)
  if (!m) throw Error('Amount must be a positive decimal string with up to 6 places')
  const units = BigInt(m[1]) * 1000000n + BigInt((m[2] || '').padEnd(6, '0'))
  if (units === 0n) throw Error('Amount must be greater than zero')
  return units
}

export function fromUnits(units) {
  const s = units.toString().padStart(7, '0')
  return (s.slice(0, -6) + '.' + s.slice(-6)).replace(/\.?0+$/, '')
}

/** Reads the paid response strictly. Anything unexpected throws instead of looking like "no freezes". */
export function readRecord(body) {
  const d = body?.data
  if (body?.source !== 'Blockchain IQ' || !Array.isArray(d?.events) || !Array.isArray(d.gaps)) throw Error('Unexpected freeze record')
  if (body.count !== d.events.length) throw Error('Freeze record count does not match its rows')
  const f = d.filters
  if (!f || f.type !== 'blacklist' || f.chain || f.token) throw Error('Freeze record was filtered differently')
  if (d.nextCursor) throw Error('Freeze record has more pages')
  const since = Date.parse(d.since + 'T00:00:00Z')
  const until = Date.parse(d.until + 'T00:00:00Z')
  if (!(since <= until)) throw Error('Freeze record has no valid date range')
  const events = d.events.map(e => {
    const time = Date.parse(e.time)
    if (!chains[e.chain] || !['USDC', 'EURC'].includes(e.token) || !['Blacklisted', 'UnBlacklisted'].includes(e.event) ||
        !ADDRESS.test(e.subject) || !Number.isFinite(time) || !Number.isInteger(e.block) || !Number.isInteger(e.logIndex))
      throw Error('Unexpected freeze event')
    return { chain: e.chain, token: e.token, frozen: e.event === 'Blacklisted', address: e.subject.toLowerCase(),
      time, block: e.block, logIndex: e.logIndex, tx: String(e.tx) }
  })
  const gaps = d.gaps.map(g => {
    if (!chains[g.chain]) throw Error('Unexpected gap')
    return { chain: g.chain, token: g.token, day: String(g.day) }
  })
  // The record covers complete UTC days, so its last covered moment is the end of `until`.
  return { since: d.since, until: d.until, coveredTo: until + DAY, events, gaps }
}

/** The newest event for each contract that has touched this address. */
function latest(events, address) {
  const rows = new Map()
  for (const e of events) {
    if (e.address !== address) continue
    const key = e.chain + ' ' + e.token
    const old = rows.get(key)
    if (!old || e.block > old.block || (e.block === old.block && e.logIndex > old.logIndex)) rows.set(key, e)
  }
  return [...rows.values()]
}

const show = e => ({ chain: e.chain, token: e.token, event: e.frozen ? 'frozen' : 'released', time: new Date(e.time).toISOString(), tx: e.tx })

/**
 * STOP: the mint would revert right now.
 * HOLD: the mint would work right now, or we can't tell, and a person should look first.
 * LAND: the live reads are clean and the record shows nothing against the address.
 */
export function judge(transfer, record, live, now, maxLagMs = 3 * DAY) {
  const { chain } = transfer
  const address = transfer.to.toLowerCase()
  const history = latest(record.events, address)
  const reasons = []
  let verdict = 'LAND'
  const add = (level, code) => {
    reasons.push(code)
    if (level === 'STOP' || verdict === 'LAND') verdict = level
  }

  if (!live) add('HOLD', 'live_state_unknown')
  if (live?.paused) add('STOP', 'usdc_paused_on_destination')
  if (live?.frozen) add('STOP', 'recipient_frozen_on_destination')

  const usdcHere = history.find(e => e.chain === chain && e.token === 'USDC')
  if (usdcHere?.frozen && !live?.frozen) add('HOLD', 'record_says_frozen_here')
  if (history.some(e => e.frozen && e !== usdcHere)) add('HOLD', 'frozen_on_another_contract')
  if (history.some(e => !e.frozen)) add('HOLD', 'released_recently')

  // An old or incomplete record can hide a freeze on another chain, so it can never support LAND.
  if (now - record.coveredTo > maxLagMs) add('HOLD', 'record_too_old')
  if (record.coveredTo - now > DAY) add('HOLD', 'record_dated_in_future')
  if (record.gaps.length) add('HOLD', 'record_has_gaps')

  return { ...transfer, verdict, reasons, history: history.map(show) }
}

/**
 * Circle freezes an address separately on each contract. This counts the USDC freezes that appear
 * on only one chain, where a destination-only check would say "fine", and for the rest the
 * minutes between the first and last chain. Freezes older than the record are not counted.
 */
export function freezePattern(record) {
  const byAddress = new Map()
  for (const e of record.events) {
    if (!e.frozen || e.token !== 'USDC') continue
    const seen = byAddress.get(e.address) || new Map()
    if (!seen.has(e.chain) || e.time < seen.get(e.chain)) seen.set(e.chain, e.time)
    byAddress.set(e.address, seen)
  }
  const spans = []
  for (const seen of byAddress.values()) {
    if (seen.size < 2) continue
    const t = [...seen.values()]
    spans.push((Math.max(...t) - Math.min(...t)) / 60000)
  }
  spans.sort((a, b) => a - b)
  const mid = spans.length >> 1
  const round = m => Math.round(m * 10) / 10
  return {
    frozenAddresses: byAddress.size,
    onOneChainOnly: byAddress.size - spans.length,
    onSeveralChains: spans.length,
    medianMinutesApart: spans.length ? round(spans.length % 2 ? spans[mid] : (spans[mid - 1] + spans[mid]) / 2) : null,
    longestMinutesApart: spans.length ? round(spans.at(-1)) : null
  }
}

export function report(transfers, record, liveFor, now) {
  const results = transfers.map(t => judge(t, record, liveFor(t), now))
  const totals = { LAND: 0n, HOLD: 0n, STOP: 0n }
  for (const r of results) totals[r.verdict] += toUnits(r.amount)
  return {
    checkedAt: new Date(now).toISOString(),
    record: { from: record.since, to: record.until, gaps: record.gaps.length },
    totals: Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, fromUnits(v)])),
    transfers: results,
    freezePattern: freezePattern(record)
  }
}
