# Jito bundle routing

## How Jito bundles work (brief)

Jito operates a network of validators that accept *bundles*: ordered lists of
up to five signed transactions that are executed atomically and sequentially —
all land in the same slot or none land at all. Searchers and dApps submit
bundles to the Jito **Block Engine**, which forwards them to the current
Jito-enabled leader. Inclusion is auctioned: bundles bid by transferring
lamports (a *tip*) to one of Jito's tip accounts inside one of the bundle's
transactions. Bundles are never exposed to the public mempool, which protects
them from front-running and sandwich attacks.

This SDK uses single-transaction bundles as a reliability and MEV-protection
channel: the same signed transaction that could go to a plain RPC node is
instead submitted as a one-element bundle, with a tip transfer appended as the
last instruction of the message.

## The JSON-RPC contract (single endpoint, four methods)

Every Block Engine call is JSON-RPC 2.0 over **HTTP POST** to one endpoint:

```
{blockEngineUrl}/api/v1/bundles
e.g. https://mainnet.block-engine.jito.wtf:443/api/v1/bundles
```

There are no other endpoints and no query-string parameters. `JitoRouter`
implements exactly four methods:

| method                      | params                    | result                          |
|-----------------------------|---------------------------|---------------------------------|
| `sendBundle`                | `[[<base58 signed txs>]]` | bundle id (string)              |
| `getBundleStatuses`         | `[[<bundle ids>]]`        | `{ context, value: [status] }`  |
| `getInflightBundleStatuses` | `[[<bundle ids>]]`        | `{ context, value: [status] }`  |
| `getTipAccounts`            | `[]`                      | array of tip account addresses  |

`JitoRouter` is transport-only: it never inspects, mutates, or rebuilds
transactions. It base58-encodes the signed bytes it is given and POSTs them.
A JSON-RPC `error` field becomes a thrown `JitoBundleError` carrying the
upstream message in `message` and the code in `details`.

## Tip accounts

- On the first `getTipAccount()` call, the router fetches the live list via
  `getTipAccounts`, caches it for `tipAccountsTtlMs` (default 10 minutes), and
  returns a **random** entry. Random selection spreads bundles across the tip
  accounts and reduces write-lock contention between bundles in the same slot.
- The 8 well-known mainnet tip accounts are kept only as the hardcoded
  `FALLBACK_TIP_ACCOUNTS` constant. They are used when the live
  `getTipAccounts` call fails, and the failure does not poison the cache — the
  next call retries the live fetch.

## Tip amounts and fallback behavior

The tip is the bundle's bid. Guidance:

- `tipLamports` defaults to `1000n` — the protocol minimum. During congested
  periods this is rarely competitive; 10 000–100 000 lamports is a more
  realistic range for timely inclusion, and latency-sensitive flows should
  query Jito's tip-floor data and price dynamically.
- The tip transfer is appended as the LAST instruction of the message before
  signing. It cannot be added later: appending an instruction to an
  already-signed serialized transaction changes the message bytes and
  invalidates every signature.

When the Block Engine is unavailable (HTTP 5xx or timeout),
`TransactionSender` falls back to plain RPC submission automatically and sets
`result.jitoUsed = false`. The already-signed transaction still carries the
tip instruction, so the tip is paid even on the RPC path — it simply buys no
bundle semantics there. Treat the tip as the cost of *attempting* Jito
inclusion. JSON-RPC level errors (e.g. an invalid bundle) are not retried via
RPC; they indicate a real problem with the submission and are rethrown.

## Operational tradeoffs

- **You pay the tip on the RPC fallback path.** Because the tip is an
  instruction inside the signed message, it executes whenever the transaction
  lands — Jito bundle or not. On fallback the lamports go to the tip account
  with no atomicity or MEV protection in return. If that is unacceptable for
  your flow, set `jitoEnabled: false` (no tip is added) and accept ordinary RPC
  delivery, or keep the tip small enough that paying it on fallback is
  tolerable.
- **`sendBundle` acceptance is not inclusion.** A bundle id means the Block
  Engine *queued* the bundle, not that it landed. Confirm inclusion with
  `getInflightBundleStatuses` (Invalid / Pending / Failed / Landed) and then
  `getBundleStatuses`, or enable the SDK's confirmation loop
  (`confirmation.enabled`) which tracks the transaction signature to your
  target commitment and rebroadcasts on cadence.
- **Bundles can silently fail to land.** If the auction does not clear, or the
  leader is not Jito-enabled, the bundle simply never lands and its blockhash
  eventually expires. The confirmation loop surfaces this deterministically as
  `BlockhashExpiredError` rather than an indefinite wait, so callers can rebuild
  with a fresh blockhash and a higher tip.
- **Tip sizing is a moving target.** Static tips under-bid during congestion
  and over-pay when the network is quiet. Query Jito's tip-floor stream (or a
  fee API such as the bundled `HeliusFeeSource`) and price the tip dynamically
  for latency-sensitive flows.
