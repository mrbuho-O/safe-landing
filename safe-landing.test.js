import test from 'node:test'
import assert from 'node:assert/strict'
import { Keypair } from '@solana/web3.js'
import { SolanaAgentKit, executeAction, createVercelAITools } from 'solana-agent-kit'
import { verifyTypedData } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { chains, freezePattern, fromUnits, judge, readRecord, toUnits } from './landing.js'
import { chainReader } from './chain.js'
import { buyRecord, PaymentError, recordUrl } from './payment.js'
import { safeLanding } from './plugin.js'
import * as example from './example.js'

const { body, now, transfers, readChain } = example
const record = readRecord(body)
const clear = { paused: false, frozen: false }
const [fresh, elsewhere, frozenHere, released] = transfers
const edit = change => { const b = structuredClone(body); change(b.data, b); return b }
const agentWith = options => {
  const agent = new SolanaAgentKit({ publicKey: Keypair.generate().publicKey }, 'http://127.0.0.1:1', {}).use(safeLanding(options))
  return { agent, check: args => executeAction(agent.actions[0], agent, args) }
}
const offline = { buy: async () => ({ body }), readChain, now: () => now }

test('amounts stay exact', () => {
  assert.equal(toUnits('0.000001'), 1n)
  assert.equal(fromUnits(toUnits('900719925474099.300001')), '900719925474099.300001')
  for (const bad of ['0', '-1', '1e3', '1.0000001', '', ' 1', '1,000']) assert.throws(() => toUnits(bad), undefined, bad)
})

test('the example gives one LAND, two HOLD and one STOP through the real kit', async () => {
  const { check } = agentWith(offline)
  const r = await check({ transfers })
  assert.equal(r.status, 'success')
  assert.deepEqual(r.transfers.map(t => [t.verdict, t.reasons]), [
    ['LAND', []],
    ['HOLD', ['frozen_on_another_contract']],
    ['STOP', ['recipient_frozen_on_destination', 'frozen_on_another_contract']],
    ['HOLD', ['released_recently']]
  ])
  assert.deepEqual(r.totals, { LAND: '120.5', HOLD: '975.25', STOP: '40' })
  assert.deepEqual(r.freezePattern, { frozenAddresses: 3, onOneChainOnly: 2, onSeveralChains: 1, medianMinutesApart: 210, longestMinutesApart: 210 })
})

test('a destination-only check would have passed the address frozen on Ethereum', () => {
  assert.equal(judge(elsewhere, record, clear, now).verdict, 'HOLD')
  assert.equal(judge(elsewhere, { ...record, events: [] }, clear, now).verdict, 'LAND')
})

test('missing, paused, conflicting, stale or gappy data never becomes LAND', () => {
  assert.deepEqual(judge(fresh, record, null, now).reasons, ['live_state_unknown'])
  assert.equal(judge(fresh, record, { paused: true, frozen: false }, now).verdict, 'STOP')
  assert.ok(judge(frozenHere, record, clear, now).reasons.includes('record_says_frozen_here'))
  assert.deepEqual(judge(fresh, record, clear, now + 4 * 86400000).reasons, ['record_too_old'])
  assert.deepEqual(judge(fresh, record, clear, now - 4 * 86400000).reasons, ['record_dated_in_future'])
  assert.deepEqual(judge(fresh, { ...record, gaps: [{}] }, clear, now).reasons, ['record_has_gaps'])
})

test('address case and row order do not change the answer', () => {
  const mixed = '0x' + 'aB'.repeat(20)
  const swapped = readRecord(edit(d => { d.events.reverse(); d.events.forEach(e => { if (e.subject === released.to) e.subject = mixed }) }))
  const r = judge({ ...released, to: mixed.toLowerCase() }, swapped, clear, now)
  assert.deepEqual(r.reasons, ['released_recently'])
  assert.equal(r.history[0].event, 'released')
})

test('a malformed, partial or differently filtered record is refused', () => {
  const bad = [
    d => { d.nextCursor = 'more' }, d => { d.filters.type = null }, d => { d.filters.chain = 'base' },
    d => { d.events[0].event = 'Frozen' }, d => { d.events[0].subject = 'nobody' }, d => { d.events[0].chain = 'solana' },
    d => { d.until = 'soon' }, d => { d.gaps = undefined }, (_, b) => { b.source = 'someone else' }, (_, b) => { b.count = 4 }
  ]
  for (const change of bad) assert.throws(() => readRecord(edit(change)))
})

test('the freeze pattern handles one chain, EURC-only and empty records', () => {
  assert.equal(freezePattern({ events: [] }).medianMinutesApart, null)
  const ethereum = record.events.filter(e => e.chain === 'ethereum')
  assert.equal(freezePattern({ events: ethereum }).onOneChainOnly, 2)
  assert.equal(freezePattern({ events: ethereum.map(e => ({ ...e, token: 'EURC' })) }).frozenAddresses, 0)
})

test('one purchase serves concurrent and later checks, and the limit holds', async () => {
  let buys = 0, time = now
  const { check } = agentWith({ ...offline, now: () => time, buy: async () => { buys++; return { body } } })
  await Promise.all([1, 2, 3].map(() => check({ transfers: [fresh] })))
  await check({ transfers: [elsewhere] })
  assert.equal(buys, 1)
  time += 7 * 3600000
  assert.match((await check({ transfers: [fresh] })).message, /Purchase limit/)
  assert.equal(buys, 1)
})

test('a payment that may have settled uses up the limit, one that never started does not', async () => {
  for (const [spent, expected] of [[true, 1], [false, 2]]) {
    let calls = 0
    const { check } = agentWith({ ...offline, buy: async () => { calls++; throw new PaymentError('x', spent) } })
    assert.equal((await check({ transfers: [fresh] })).verdict, 'HOLD')
    await check({ transfers: [fresh] })
    assert.equal(calls, expected)
  }
})

test('invalid model input never buys or reads anything', async () => {
  let calls = 0
  const { agent, check } = agentWith({ ...offline, buy: async () => { calls++ }, readChain: async () => { calls++ } })
  for (const args of [{}, { transfers: [] }, { transfers: [{ ...fresh, chain: 'solana' }] }, { transfers: [{ ...fresh, to: '0x1' }] },
    { transfers: [{ ...fresh, amount: '-5' }] }, { transfers: [fresh], maxPurchases: 9 }, { transfers: Array(51).fill(fresh) }]) {
    assert.equal((await check(args)).status, 'error')
    assert.equal((await agent.actions[0].handler(agent, args)).status, 'error')
  }
  assert.equal(calls, 0)
})

test('without a buyer the plugin can only refuse', async () => {
  const { check } = agentWith({ readChain, now: () => now })
  assert.match((await check({ transfers: [fresh] })).message, /no buyer/)
})

test('the kit exposes the check to the Vercel AI SDK, and not the burn helper', () => {
  const { agent } = agentWith(offline)
  const tools = createVercelAITools(agent, agent.actions)
  assert.match(Object.values(tools)[0].description, /CCTP/)
  assert.deepEqual(agent.actions.map(a => a.name), ['CHECK_USDC_LANDING'])
})

test('burnIfClear burns only LAND, rereads state each time and stops at an unclear burn', async () => {
  const { agent } = agentWith(offline)
  const burned = []
  const done = await agent.methods.burnIfClear(agent, { transfers }, async t => { burned.push(t.to); return 'sig' })
  assert.deepEqual(burned, [fresh.to])
  assert.deepEqual(done.results.map(r => r.burned), [true, false, false, false])

  let reads = 0
  const late = agentWith({ ...offline, readChain: async () => ({ paused: ++reads > 1, frozen: false }) }).agent
  const second = await late.methods.burnIfClear(late, { transfers: [fresh, fresh] }, async () => 'sig')
  assert.deepEqual(second.results.map(r => r.burned), [true, false])

  const broken = await agent.methods.burnIfClear(agent, { transfers: [fresh, fresh] }, async () => { throw Error('timeout') })
  assert.equal(broken.results[0].burned, 'unknown')
  assert.equal(broken.notReached.length, 1)
})

test('burnIfClear keeps earlier results when the record expires halfway', async () => {
  let time = now
  const { agent } = agentWith({ ...offline, now: () => time })
  const r = await agent.methods.burnIfClear(agent, { transfers: [fresh, fresh] }, async () => { time += 7 * 3600000; return 'sig' })
  assert.equal(r.results[0].signature, 'sig')
  assert.match(r.stopped, /Purchase limit/)
  assert.equal(r.notReached.length, 1)
})

test('chain reads check the chain and refuse odd answers', async () => {
  const word = n => '0x' + String(n).padStart(64, '0')
  const rpc = answers => chainReader({ base: 'http://rpc' }, async (_url, o) => {
    const { method, params } = JSON.parse(o.body)
    const result = method === 'eth_chainId' ? answers.id ?? '0x2105' : params[0].data === '0x5c975abb' ? answers.paused ?? word(0) : answers.frozen ?? word(0)
    if (method === 'eth_call') assert.equal(params[0].to, chains.base.usdc)
    return Response.json({ result })
  })('base', fresh.to)
  assert.deepEqual(await rpc({}), clear)
  assert.deepEqual(await rpc({ frozen: word(1) }), { paused: false, frozen: true })
  for (const odd of [{ id: '0x1' }, { paused: '0x' }, { frozen: word(2) }]) assert.equal(await rpc(odd), null)
})

// Payment tests use a throwaway key and a fake seller.
const url = recordUrl(now)
const terms = { scheme: 'exact', network: 'eip155:8453', amount: '20000', asset: chains.base.usdc,
  payTo: '0x617dA9383fbA67e86137BC4924b8b7E400fB7C9e', maxTimeoutSeconds: 300, extra: { name: 'USD Coin', version: '2' } }
const encode = o => Buffer.from(JSON.stringify(o)).toString('base64')
const challenge = (changes = {}, resource = { url }) => new Response(null, { status: 402,
  headers: { 'payment-required': encode({ x402Version: 2, resource, accepts: [{ ...terms, ...changes }] }) } })
const tx = '0x' + 'a'.repeat(64)

test('changed terms are refused before anything is signed', async () => {
  let signed = 0
  const signer = { address: fresh.to, signTypedData: () => signed++ }
  for (const change of [{ amount: '20001' }, { payTo: fresh.to }, { asset: fresh.to }, { network: 'eip155:1' }, { scheme: 'upto' },
    { maxTimeoutSeconds: 10 }, { extra: { name: 'USD Coin', version: '2', assetTransferMethod: 'permit2' } }])
    await assert.rejects(buyRecord(signer, async () => challenge(change), now), e => e.spent === false)
  await assert.rejects(buyRecord(signer, async () => challenge({}, { url: 'https://example.com' }), now), e => e.spent === false)
  assert.equal(signed, 0)
})

test('one valid signature goes out, and a lost answer is never retried', async () => {
  const account = privateKeyToAccount(generatePrivateKey())
  const seller = answer => {
    let paid = 0
    return { count: () => paid, request: async (target, o) => {
      assert.equal(target, url)
      const header = o.headers['PAYMENT-SIGNATURE']
      if (!header) return challenge()
      paid++
      const { authorization, signature } = JSON.parse(Buffer.from(header, 'base64')).payload
      assert.equal(authorization.value, '20000')
      assert.ok(await verifyTypedData({ address: account.address, signature, primaryType: 'TransferWithAuthorization', message: authorization,
        domain: { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: chains.base.usdc },
        types: { TransferWithAuthorization: [['from', 'address'], ['to', 'address'], ['value', 'uint256'], ['validAfter', 'uint256'],
          ['validBefore', 'uint256'], ['nonce', 'bytes32']].map(([name, type]) => ({ name, type })) } }))
      return answer()
    } }
  }
  const receipt = changes => ({ 'payment-response': encode({ success: true, network: 'eip155:8453', transaction: tx, payer: account.address, ...changes }) })

  const good = seller(() => Response.json(body, { headers: receipt() }))
  const paid = await buyRecord(account, good.request, now)
  assert.equal(paid.transaction, tx)
  assert.equal(readRecord(paid.body).events.length, 5)

  for (const answer of [
    () => { throw Error('socket closed') },
    () => Response.json({}, { status: 500, headers: receipt() }),
    () => Response.json(body, { headers: receipt({ payer: fresh.to }) }),
    () => Response.json(body)
  ]) {
    const bad = seller(answer)
    await assert.rejects(buyRecord(account, bad.request, now), e => e.spent === true && /Check the wallet/.test(e.message))
    assert.equal(bad.count(), 1)
  }
})
