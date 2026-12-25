# Safe Landing

A Solana Agent Kit plugin that checks whether USDC leaving Solana can land.

With Circle's CCTP, an agent burns USDC on Solana and it is minted on another chain. The burn can't be undone. If Circle has blacklisted the recipient on the destination chain, or paused USDC there, [the mint reverts](https://github.com/circlefin/stablecoin-evm/blob/master/contracts/v1/FiatTokenV1.sol) and the money is stuck in between.

Checking the destination contract catches that case. It misses another one: Circle freezes an address separately on each contract. On December 25, 2026 I took the 91 addresses frozen on Ethereum USDC in the last 90 days and asked the Base contract about each one. **64 of the 91 were open on Base.** A destination-only check would have cleared all 64.

One $0.02 call to Blockchain IQ returns 90 days of freezes and releases for USDC and EURC on Ethereum, Base and Arbitrum. The plugin combines that record with free live reads and gives each transfer one verdict:

| Verdict | Meaning |
| --- | --- |
| `STOP` | The mint would revert now. The recipient is frozen or USDC is paused there. |
| `HOLD` | A person should look first. The address is frozen on another contract, was released recently, or something couldn't be checked. |
| `LAND` | The live reads are clean and the record shows nothing against the address. |

Missing, old or odd data always gives `HOLD`, never `LAND`.

## Try it for free

You need Node.js 22.14 or later.

```sh
npm ci --ignore-scripts
npm test
npm run demo
npm run quote
```

`demo` runs four made-up transfers through the real kit, offline. `quote` checks the live price and payee without signing anything.

## Make one paid call

Use a small, dedicated Base wallet holding at least 0.02 USDC. It needs no ETH. Put its key in `BIQ_PRIVATE_KEY` through your secret manager, not in a file or on the command line.

```sh
npm run check -- --pay 0.02 base:0x1111111111111111111111111111111111111111:250
```

Transfers are written `chain:address:amount`, and you can list up to 50. The answer is saved in `local/record.json`, so later checks can reuse it without paying or needing a key:

```sh
npm run check -- --saved base:0x1111111111111111111111111111111111111111:250 arbitrum:0x2222222222222222222222222222222222222222:40
```

The `purchase` field is the payment's transaction hash. The contest entry's own paid call is [this one](https://basescan.org/tx/0x26958752d67c9610864036578e4ca490a9430a9a5eef9444748a6f91730f8d6f).

## Use it in an agent

```js
import { SolanaAgentKit, createVercelAITools } from 'solana-agent-kit'
import { privateKeyToAccount } from 'viem/accounts'
import { buyRecord } from './payment.js'
import { safeLanding } from './plugin.js'

const buyer = privateKeyToAccount(process.env.BIQ_PRIVATE_KEY)
const agent = new SolanaAgentKit(solanaWallet, rpcUrl, {})
  .use(safeLanding({ buy: () => buyRecord(buyer), maxPurchases: 1 }))

const tools = createVercelAITools(agent, agent.actions) // adds CHECK_USDC_LANDING
```

The model can only choose which transfers to check. It can't change the price, the seller, the purchase limit or the RPC, and the action never signs a Solana transaction.

To enforce the verdict in your own code, pass your CCTP burn to `burnIfClear`. It checks each transfer again just before its burn, burns only on `LAND`, and stops at the first burn whose result is unclear:

```js
const { results, notReached } = await agent.methods.burnIfClear(agent, { transfers }, t => myCctpBurn(t))
```

## How payment is handled

- The chain, token, payee, price and URL are fixed in `payment.js`. If any of them changes, it stops before signing.
- Each purchase is one signature that expires after 90 seconds. Nothing is retried automatically.
- If the answer is lost after signing, the purchase still counts toward the limit. The command line also leaves `local/pending.json` and won't buy again until you've checked the wallet and deleted that file.
- One record serves every check for six hours, including checks running at the same time.

## What it can't tell you

- One call covers 90 days. The live read catches older freezes on the destination chain, but not older ones on the other two.
- The record covers complete UTC days, so a freeze made today on another chain won't be in it yet.
- `LAND` describes the moment of the check. An address can be frozen between the burn and the mint.
- It doesn't check CCTP fees, minter allowances, sanctions lists or who owns an address. A freeze doesn't tell you why it happened.
- The public RPCs in `chain.js` are for trying it out. For real payouts, pass your own: `safeLanding({ readChain: chainReader({ ethereum, base, arbitrum }) })`.

Each report also includes `freezePattern`. It shows how many addresses in the record have a USDC freeze on only one chain, and how far apart the freezes were for the rest.

The scripts use `--no-addons`. Solana's token library depends on `bigint-buffer`, whose native code has a [known overflow](https://github.com/advisories/GHSA-3gc7-fjrx-p6mg), and this keeps that code from loading. You'll see one line about pure JS on startup. `package.json` also pins newer versions of some of the kit's dependencies to clear the other `npm audit` findings.

Built with AI help. MIT license. The paid response isn't included in this repository.
