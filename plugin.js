import { z } from 'zod'
import { chains, readRecord, report, toUnits } from './landing.js'
import { chainReader } from './chain.js'

export const input = z.object({
  transfers: z.array(z.object({
    chain: z.enum(Object.keys(chains)).describe('Destination chain of the CCTP transfer'),
    to: z.string().regex(/^0x[0-9a-fA-F]{40}$/).describe('Address that will receive the USDC there'),
    amount: z.string().refine(v => { try { return toUnits(v) > 0n } catch { return false } })
      .describe('USDC amount as a decimal string, for example "250.00"')
  }).strict()).min(1).max(50)
}).strict()

/**
 * Solana Agent Kit plugin.
 *
 * buy          () => Promise<{ body, transaction? }>. The host decides who signs. Leave it out and
 *              nothing can be bought.
 * maxPurchases how many records this process may buy in total. A payment that may have settled counts.
 * readChain    (chain, address) => Promise<{ paused, frozen } | null>, free reads.
 *
 * The model only chooses the transfers to check. It can't change the price, the seller, the
 * number of purchases or the RPC, and nothing here can sign a Solana transaction.
 */
export function safeLanding({ buy, maxPurchases = 1, maxAgeMs = 6 * 3600000, readChain = chainReader(), now = Date.now } = {}) {
  let cached // { record, transaction, at }
  let pending
  let bought = 0

  async function record() {
    if (cached && now() - cached.at < maxAgeMs) return cached
    if (pending) return pending
    if (!buy) throw Error('No freeze record loaded and no buyer configured')
    if (bought >= maxPurchases) throw Error('Purchase limit reached')
    bought++
    pending = (async () => {
      let paid
      try {
        paid = await buy()
      } catch (e) {
        if (e.spent === false) bought-- // nothing was signed, so the allowance is still there
        throw e
      }
      cached = { record: readRecord(paid.body), transaction: paid.transaction ?? null, at: now() }
      return cached
    })()
    try { return await pending } finally { pending = undefined }
  }

  async function check(raw) {
    const { transfers } = input.parse(raw)
    const paid = await record()
    const key = t => t.chain + ' ' + t.to.toLowerCase()
    const unique = [...new Map(transfers.map(t => [key(t), t])).values()]
    const live = new Map()
    for (let i = 0; i < unique.length; i += 5) // small groups, so public RPCs don't throttle us
      await Promise.all(unique.slice(i, i + 5).map(async t => live.set(key(t), await readChain(t.chain, t.to).catch(() => null))))
    return { ...report(transfers, paid.record, t => live.get(key(t)), now()), purchase: paid.transaction }
  }

  /**
   * For host code, not exposed to the model. Rechecks each transfer just before its burn and calls
   * `burn` only for LAND. The first failure ends the run, because an unclear burn must not be repeated.
   */
  async function burnIfClear(raw, burn) {
    const { transfers } = input.parse(raw)
    const out = []
    for (const t of transfers) {
      let result
      try {
        ({ transfers: [result] } = await check({ transfers: [t] }))
      } catch (e) {
        return { results: out, notReached: transfers.slice(out.length), stopped: String(e.message) }
      }
      if (result.verdict !== 'LAND') { out.push({ ...result, burned: false }); continue }
      try {
        out.push({ ...result, burned: true, signature: await burn(t) })
      } catch (e) {
        out.push({ ...result, burned: 'unknown', error: String(e.message) })
        break
      }
    }
    return { results: out, notReached: transfers.slice(out.length) }
  }

  const action = {
    name: 'CHECK_USDC_LANDING',
    similes: ['check cctp recipient', 'can this usdc transfer land', 'check bridge payout addresses'],
    description: 'Before burning USDC on Solana with CCTP, check that Circle\'s contract on Ethereum, Base or Arbitrum will accept the mint for each recipient. ' +
      'Returns LAND, HOLD or STOP with reasons. Only burn for LAND. Ask a person about HOLD. This action never sends funds.',
    examples: [[{
      input: { transfers: [{ chain: 'base', to: '0x1111111111111111111111111111111111111111', amount: '250' }] },
      output: { status: 'success', totals: { LAND: '0', HOLD: '250', STOP: '0' },
        transfers: [{ verdict: 'HOLD', reasons: ['frozen_on_another_contract'] }] },
      explanation: 'The address is still open on Base, but Circle has already frozen it on Ethereum.'
    }]],
    schema: input,
    handler: async (_agent, args) => {
      try {
        return { status: 'success', ...(await check(args)) }
      } catch (e) {
        return { status: 'error', verdict: 'HOLD', message: e instanceof z.ZodError ? 'Invalid transfers' : String(e.message) }
      }
    }
  }

  return {
    name: 'safe-landing',
    methods: { checkUsdcLanding: (_agent, args) => check(args), burnIfClear: (_agent, args, burn) => burnIfClear(args, burn) },
    actions: [action],
    initialize() {}
  }
}
