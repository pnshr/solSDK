#!/usr/bin/env node
/**
 * Read-only live verification against real infrastructure. Exercises only
 * non-mutating paths (no transaction submission, no SOL spent):
 *   - RpcPool health cycle (getSlot latency + slot lag)
 *   - FeeEstimator (getRecentPrioritizationFees p75)
 *   - JitoRouter.getTipAccount (Block Engine getTipAccounts)
 *
 * Gated on SOLANA_RPC_URL so CI without secrets skips it cleanly.
 *
 * Usage:
 *   SOLANA_RPC_URL="https://your-rpc?api-key=..." npm run test:live-readonly
 *   SOLANA_RPC_URL="https://rpc-a,https://rpc-b" npm run test:live-readonly
 */
import { RpcPool, FeeEstimator, JitoRouter } from '../dist/index.js';

const rpcEnv = process.env.SOLANA_RPC_URL;
if (!rpcEnv) {
  console.log('test:live-readonly skipped — set SOLANA_RPC_URL to run (comma-separate multiple endpoints).');
  process.exit(0);
}

const endpoints = rpcEnv.split(',').map((s) => s.trim()).filter(Boolean);
const blockEngineUrl = process.env.JITO_BLOCK_ENGINE_URL ?? 'https://mainnet.block-engine.jito.wtf:443';

function redact(url) {
  return url.replace(/api-key=[^&]+/i, 'api-key=***');
}

async function main() {
  const pool = new RpcPool({
    endpoints,
    healthCheckIntervalMs: 10_000,
    maxLatencyMs: 3_000,
    maxSlotLag: 150,
    circuitBreakerThreshold: 5,
    circuitBreakerResetMs: 30_000,
  });

  let ok = true;

  console.log('› RpcPool health:');
  const snapshots = await pool.healthChecker.runCycle();
  for (const s of snapshots) {
    console.log(`  ${s.healthy ? '✓' : '✗'} ${redact(s.endpoint)}  ${s.latencyMs}ms  slotLag=${s.slotLag}  ${s.error ?? ''}`);
    if (!s.healthy) ok = false;
  }

  console.log('› FeeEstimator:');
  try {
    const fee = await new FeeEstimator({ pool, defaultMicroLamports: 1_000n }).estimate();
    console.log(`  ✓ ${fee.microLamports} µ-lamports (source=${fee.source}, cuLimit=${fee.computeUnitLimit})`);
  } catch (e) {
    console.log(`  ✗ ${e.message}`);
    ok = false;
  }

  console.log('› Jito Block Engine:');
  try {
    const tip = await new JitoRouter({ blockEngineUrl }).getTipAccount();
    console.log(`  ✓ tip account: ${tip}`);
  } catch (e) {
    console.log(`  ✗ ${e.message}`);
    ok = false;
  }

  pool.stop();
  console.log(ok ? '\nlive read-only verification PASSED' : '\nlive read-only verification had failures');
  process.exit(ok ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
