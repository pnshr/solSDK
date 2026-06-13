# solana-resilience-sdk

`solana-resilience-sdk` is a production-grade reliability layer between your Solana dApp and the network. It pools multiple RPC endpoints behind health checks (latency + slot lag), per-endpoint circuit breakers and weighted round-robin load balancing, submits transactions with dynamic priority fees, exponential-backoff retries and rebroadcast, optionally routes through the Jito Block Engine for MEV-protected bundle inclusion (with automatic RPC fallback), and reports everything through OpenTelemetry metrics. RPC providers fail, rate-limit and lag in production every day — this SDK turns those incidents into non-events instead of dropped transactions.

## Install

```sh
npm install solana-resilience-sdk
```

## Quick start

```ts
import { address, generateKeyPairSigner } from '@solana/kit';
import { getTransferSolInstruction } from '@solana-program/system';
import { createTransactionSender, FeeEstimator, loadConfig, RpcPool } from 'solana-resilience-sdk';

const config = loadConfig({ endpoints: ['https://rpc-1.example.com', 'https://rpc-2.example.com'] });
const pool = new RpcPool(config);
pool.start();

const sender = createTransactionSender({
  pool,
  feeEstimator: new FeeEstimator({ pool, defaultMicroLamports: config.defaultMicroLamports }),
});
const signer = await generateKeyPairSigner();
const { signature } = await sender.send({
  signer,
  instructions: [getTransferSolInstruction({ source: signer, destination: address('…'), amount: 1_000n })],
});
```

### Reliability features beyond submit

- **Confirmation + rebroadcast (opt-in).** Pass `confirmation: { enabled: true, commitment: 'confirmed' }` to `createTransactionSender`. `send` then resolves only once the transaction reaches the target commitment — polling signature status, rebroadcasting the same signed bytes on cadence, and rejecting deterministically with `BlockhashExpiredError` (block height passed `lastValidBlockHeight`) or `ConfirmationTimeoutError`. The result gains `confirmed`, `confirmationStatus` and `slot`.
- **Automatic rebuild on expiry (opt-in).** Add `maxBlockhashRebuilds: 2` and an expired blockhash no longer dead-ends: the sender fetches a fresh blockhash + fee estimate, re-signs (a new blockhash means a new signature — never a resend of dead bytes), resubmits, and keeps confirming. `result.rebuilds` reports how many times it did so.
- **Real Wallet Standard wallets.** `createWalletAdapterSigner(wallet, account)` accepts the official `@wallet-standard/base` `Wallet`/`WalletAccount` types — so any compliant wallet (Phantom, Solflare, Backpack, …) works. Discover them with `@wallet-standard/app`'s `getWallets()`; see [examples/wallet-send.ts](examples/wallet-send.ts).
- **Retry-After aware.** When an endpoint replies `429` with a `Retry-After` header, the LoadBalancer de-prioritises it for exactly that long while routing to healthy peers (`parseRetryAfter` + `loadBalancer.setCooldown`).
- **Concrete external fee source.** `HeliusFeeSource` implements `FeeSource` (Helius `getPriorityFeeEstimate`, injectable fetch, timeout); wire it as `FeeEstimator`'s `secondarySource` so priority fees survive an RPC outage.

## Configuration reference

| key                       | type     | default                                     |
|---------------------------|----------|---------------------------------------------|
| `endpoints`               | string[] | (required)                                  |
| `healthCheckIntervalMs`   | number   | `10000`                                     |
| `maxLatencyMs`            | number   | `3000`                                      |
| `maxSlotLag`              | number   | `150`                                       |
| `circuitBreakerThreshold` | number   | `5`                                         |
| `circuitBreakerResetMs`   | number   | `30000`                                     |
| `maxRetries`              | number   | `5`                                         |
| `retryBaseMs`             | number   | `250`                                       |
| `jitoEnabled`             | boolean  | `false`                                     |
| `blockEngineUrl`          | string   | `https://mainnet.block-engine.jito.wtf:443` |
| `tipLamports`             | bigint   | `1000n`                                     |
| `tipAccountsTtlMs`        | number   | `600000`                                    |
| `defaultMicroLamports`    | bigint   | `1000n`                                     |
| `observability`           | object   | `{ otlp?, datadog? }`                       |

Notes: in JSON config files, `tipLamports` and `defaultMicroLamports` may be written as integers or decimal strings — `loadConfig` coerces them to `bigint`. Invalid values throw `ConfigValidationError` with per-key `details`.

## Observability

All six SDK instruments (`rpc_request_total`, `rpc_latency_ms`, `circuit_state_changes_total`, `tx_submitted_total`, `tx_retries_total`, `priority_fee_microlamports`) record through the provider-agnostic `@opentelemetry/api`. `initObservability` wires the SDK's `MeterProvider`; alternatively, register your own global meter provider and skip it entirely.

Endpoint health and transaction status are observable through these six without extra instruments: `circuit_state_changes_total{endpoint,to_state}` + `rpc_request_total{endpoint,outcome}` + `rpc_latency_ms{endpoint}` track per-endpoint health, and `tx_submitted_total{route,outcome}` carries both submission outcomes (`success`/`error`/`fallback`/`exhausted`) and the post-submit confirmation lifecycle (`confirmed`/`failed`/`expired`/`confirm-timeout`).

OTLP (gRPC collector):

```ts
import { initObservability } from 'solana-resilience-sdk';

initObservability({
  observability: {
    otlp: { endpoint: 'http://localhost:4317', exportIntervalMs: 60_000 },
  },
});
```

Datadog (DogStatsD over UDP, no agent library needed):

```ts
import { initObservability } from 'solana-resilience-sdk';

initObservability({
  observability: {
    datadog: { host: '127.0.0.1', port: 8125, prefix: 'mydapp.', exportIntervalMs: 10_000 },
  },
});
```

Both can be enabled at once; each gets its own periodic exporting reader.

## CLI

The `solana-resilience-diagnostics` binary (or `node dist/cli/diagnostics.js`) ships four subcommands. All accept `--config <path>` (JSON file, default `./resilience.config.json`) and `--json`.

```sh
# per-endpoint health, latency, slot lag and circuit state
solana-resilience-diagnostics health --config ./resilience.config.json

# dump current metric values as a table
# (the CLI runs in its own process, so it wires a local in-memory meter,
#  performs one health cycle + one fee estimate, then prints the instruments
#  that fired. To scrape a long-running app instead, point an OTLP/Datadog
#  collector at it via initObservability and query that backend.)
solana-resilience-diagnostics metrics --config ./resilience.config.json --json

# resolve a transaction signature (via RPC) or a bundle id (via Jito)
solana-resilience-diagnostics tx-status 5KtP…signature --config ./resilience.config.json
solana-resilience-diagnostics tx-status 123e4567-e89b-42d3-a456-426614174000 --config ./resilience.config.json

# show the FeeEstimator output and which source won
solana-resilience-diagnostics fees --config ./resilience.config.json --json
```

Example `resilience.config.json`:

```json
{
  "endpoints": ["https://rpc-1.example.com", "https://rpc-2.example.com"],
  "jitoEnabled": true,
  "tipLamports": 10000
}
```

## Verification

The unit/simulation/integration suite (115+ tests) mocks `fetch`/RPC so failure modes are deterministic and CI-safe. The read-only paths can be verified against **live mainnet + the Jito Block Engine** with a bundled script:

```sh
SOLANA_RPC_URL="https://your-rpc?api-key=..." npm run test:live-readonly
# checks RpcPool health, FeeEstimator (rpc-p75), and JitoRouter.getTipAccount
```

It is env-gated (skips cleanly when `SOLANA_RPC_URL` is unset) and only touches non-mutating endpoints — no transaction is submitted, no SOL spent. Submit/confirm paths are exercised in simulation rather than on-chain; run [examples/basic-send.ts](examples/basic-send.ts) against devnet with a funded key to drive them end-to-end. Browser wallet integration (Phantom/Solflare/Backpack) is documented in [docs/wallet-integration.md](docs/wallet-integration.md).

See [docs/architecture.md](docs/architecture.md) for the system design and [docs/jito-routing.md](docs/jito-routing.md) for bundle routing details.
