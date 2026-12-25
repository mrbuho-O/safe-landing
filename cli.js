import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { Keypair } from '@solana/web3.js'
import { SolanaAgentKit, executeAction } from 'solana-agent-kit'
import { privateKeyToAccount } from 'viem/accounts'
import { buyRecord, quote } from './payment.js'
import { safeLanding } from './plugin.js'
import * as example from './example.js'

const RECORD = 'local/record.json'
const PENDING = 'local/pending.json'

// The check only reads, so the kit gets a wallet that refuses to sign.
const refuse = async () => { throw Error('This tool never signs Solana transactions') }
const wallet = {
  publicKey: Keypair.generate().publicKey,
  signTransaction: refuse, signAllTransactions: refuse, sendTransaction: refuse, signAndSendTransaction: refuse, signMessage: refuse
}

async function run(options, transfers) {
  const agent = new SolanaAgentKit(wallet, 'https://api.mainnet-beta.solana.com', {}).use(safeLanding(options))
  const action = agent.actions.find(a => a.name === 'CHECK_USDC_LANDING')
  const result = await executeAction(action, agent, { transfers })
  console.log(JSON.stringify(result, null, 2))
  if (result.status !== 'success') process.exitCode = 1
}

const parse = args => args.map(a => {
  const [chain, to, amount] = a.split(':')
  return { chain, to, amount }
})

async function buyOnce() {
  const key = process.env.BIQ_PRIVATE_KEY
  if (!key) throw Error('Set BIQ_PRIVATE_KEY for a small, dedicated Base wallet')
  let account
  try { account = privateKeyToAccount(key) } catch { throw Error('BIQ_PRIVATE_KEY is not a valid key') }
  mkdirSync('local', { recursive: true })
  try {
    writeFileSync(PENDING, JSON.stringify({ at: new Date().toISOString(), payer: account.address }), { flag: 'wx' })
  } catch {
    throw Error(`${PENDING} exists, so an earlier payment is unresolved. Check that wallet on Base, then delete the file.`)
  }
  try {
    const paid = await buyRecord(account)
    writeFileSync(RECORD, JSON.stringify(paid))
    rmSync(PENDING)
    return paid
  } catch (e) {
    if (e.spent === false) rmSync(PENDING)
    throw e
  }
}

async function main() {
  const [command, ...args] = process.argv.slice(2)
  if (command === 'demo') {
    console.log('Offline example. Every address and freeze below is made up.')
    return run({ buy: async () => ({ body: example.body }), readChain: example.readChain, now: () => example.now }, example.transfers)
  }
  if (command === 'quote') {
    const { resource, accepted } = await quote()
    return console.log(JSON.stringify({ url: resource.url, usdc: Number(accepted.amount) / 1e6, payTo: accepted.payTo, network: accepted.network }, null, 2))
  }
  if (command === 'check') {
    const saved = args[0] === '--saved'
    const pay = args[0] === '--pay' && args[1] === '0.02'
    if (saved || pay)
      return run({ buy: saved ? async () => JSON.parse(readFileSync(RECORD, 'utf8')) : buyOnce }, parse(args.slice(saved ? 1 : 2)))
  }
  throw Error('Use: demo | quote | check --pay 0.02 chain:address:amount ... | check --saved chain:address:amount ...')
}

main().catch(e => {
  console.error(e.message)
  process.exitCode = 1
})
