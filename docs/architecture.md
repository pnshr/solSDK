# Architecture

## System diagram (data flow)

```
                 ┌───────────────────────────── dApp ─────────────────────────────┐
                 │  instructions + signer            config            pino logger │
                 └───────┬─────────────────────────────┬───────────────────┬──────┘
                         │                             │                   │
                         ▼                             ▼                   ▼
┌──────────────────────────────────────────── solana-resilience-sdk ──────────────────────────┐
│                                                                                             │
│   ┌──────────────┐    estimate()   ┌──────────────────┐                                     │
│   │ FeeEstimator │◄────────────────│ TransactionSender│───────────────┐                     │
│   └──────┬───────┘                 └───────┬──────────┘  sendBundle() │                     │
│          │ getRecentPrioritizationFees     │ getConnection()          ▼                     │
│          ▼                                 ▼                  ┌────────────┐                │
│   ┌─────────────────────────────────────────────────┐         │ JitoRouter │                │
│   │                    RpcPool                      │         └─────┬──────┘                │
│   │  ┌───────────────┐      ┌────────────────────┐  │               │                       │
│   │  │ HealthChecker │─────▶│    LoadBalancer    │  │               │                       │
│   │  │ (getSlot loop)│      │ WRR + breakers     │  │               │                       │
│   │  └───────────────┘      └────────────────────┘  │               │                       │
│   └──────┬──────────────┬──────────────┬────────────┘               │                       │
└──────────┼──────────────┼──────────────┼────────────────────────────┼───────────────────────┘
           │              │              │                            │ POST /api/v1/bundles
           ▼              ▼              ▼                            ▼
      ┌─────────┐    ┌─────────┐    ┌─────────┐            ┌────────────────────┐
      │  RPC 1  │    │  RPC 2  │    │  RPC N  │            │ Jito Block Engine  │
      └─────────┘    └─────────┘    └─────────┘            └────────────────────┘
```

`createWalletAdapterSigner` (wallet/WalletAdapter.ts) plugs browser wallets in
at the `signer` arrow: it wraps a Wallet Standard wallet + account into a Kit
`TransactionSigner` consumed by TransactionSender.

When `confirmation.enabled` is set, TransactionSender does not return at submit
time; it hands off to the confirmation loop (transaction/confirmation.ts):

```
 submit ──▶ confirmTransaction(loop):
              ├─ getSignatureStatuses ──▶ reached target commitment? ──▶ done
              ├─ getBlockHeight ───────▶ height > lastValidBlockHeight? ──▶ BlockhashExpiredError
              ├─ elapsed > timeoutMs? ──▶ ConfirmationTimeoutError
              └─ every rebroadcastIntervalMs ──▶ re-send the SAME signed bytes
```

Rebroadcast never re-signs: the wire bytes are immutable, so resending is safe
and idempotent at the cluster.

## Module dependency graph

```
index.ts ──▶ everything below (re-exports only)

cli/diagnostics.ts ──▶ RpcPool, FeeEstimator, JitoRouter, Metrics, config

transaction/TransactionSender.ts ──▶ rpc/RpcPool.ts
                                 ──▶ transaction/FeeEstimator.ts
                                 ──▶ transaction/JitoRouter.ts
transaction/FeeEstimator.ts ─────▶ (pool interface)
transaction/JitoRouter.ts ───────▶ errors.ts

rpc/RpcPool.ts ──▶ rpc/HealthChecker.ts ──▶ rpc/LoadBalancer.ts
wallet/WalletAdapter.ts ──▶ errors.ts

observability/initObservability.ts ──▶ observability/DatadogStatsDExporter.ts
observability/Metrics.ts            (api-only; imported by rpc/* and transaction/*)

errors.ts, config.ts, logger.ts     (leaf modules, no internal deps)
```

Direction of arrows = "imports". There are no cycles; `Metrics.ts` depends
only on `@opentelemetry/api`, never on the SDK pipeline, so instrumented
modules stay exporter-agnostic.

## Circuit breaker FSM

One breaker per endpoint, owned by the LoadBalancer:

```
                    consecutive failures >= circuitBreakerThreshold
        ┌──────────┐ ─────────────────────────────────────────────▶ ┌──────────┐
        │  CLOSED  │                                                │   OPEN   │
        └──────────┘ ◀──┐                                           └────┬─────┘
              ▲         │                                                │
              │         │ probe request succeeds                        │ circuitBreakerResetMs
              │         │                                                │ timer elapses
              │         │                  ┌───────────┐                 │
              │         └───────────────── │ HALF_OPEN │ ◀───────────────┘
              │                            └─────┬─────┘
              │ (any success resets the          │
              │  failure streak)                 │ probe request fails
              │                                  ▼
              └────────────────────────────── back to OPEN (timer re-arms)
```

Every transition is emitted on the LoadBalancer's `transition` emitter
(consumed by `RpcPool.getConnection()` step 3 for its event-driven wait) and
counted in `circuit_state_changes_total{endpoint,to_state}`.

## Observability pipeline

```
 instruments (Metrics.ts, @opentelemetry/api only)
   rpc_request_total            counter    {endpoint, method, outcome}
   rpc_latency_ms               histogram  {endpoint, method}
   circuit_state_changes_total  counter    {endpoint, to_state}
   tx_submitted_total           counter    {route=rpc|jito, outcome}
   tx_retries_total             counter    {reason}
   priority_fee_microlamports   histogram  {source}
        │
        ▼  metrics.getMeter('solana-resilience-sdk')
 global MeterProvider  ◀── registered by initObservability(config)
        │
        ├──▶ PeriodicExportingMetricReader ──▶ OTLPMetricExporter (gRPC) ──▶ OTel collector
        │
        └──▶ PeriodicExportingMetricReader ──▶ DatadogStatsDExporter ──▶ UDP datagrams
                                               (counter → |c, histogram → |h,   to DogStatsD
                                                gauge → |g, labels → |#tag:value)
```

The OTel instruments are the single source of truth: the SDK keeps no parallel
in-memory snapshots, so there is no double accounting between exporters — both
readers observe the same instrument state.
