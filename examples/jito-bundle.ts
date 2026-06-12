/**
 * Jito-routed submission: the sender appends a tip transfer as the LAST
 * instruction of the message before signing, then submits the signed bytes
 * as a single-transaction bundle through the Block Engine. On Block Engine
 * 5xx/timeout it degrades to plain RPC automatically.
 *
 * Run with: npx tsx examples/jito-bundle.ts
 */
import { address, generateKeyPairSigner } from '@solana/kit';
import { getTransferSolInstruction } from '@solana-program/system';
import {
  createTransactionSender,
  FeeEstimator,
  JitoRouter,
  loadConfig,
  RpcPool,
} from '../src/index.js';

async function main() {
  const config = loadConfig({
    endpoints: ['https://api.mainnet-beta.solana.com'],
    jitoEnabled: true,
    tipLamports: 10_000, // be competitive: tips below ~1000 lamports rarely land
  });

  const pool = new RpcPool(config);
  pool.start();

  const jitoRouter = new JitoRouter({
    blockEngineUrl: config.blockEngineUrl,
    tipAccountsTtlMs: config.tipAccountsTtlMs,
  });
  const feeEstimator = new FeeEstimator({ pool, defaultMicroLamports: config.defaultMicroLamports });
  const sender = createTransactionSender({
    pool,
    feeEstimator,
    jitoRouter,
    jitoEnabled: config.jitoEnabled,
    tipLamports: config.tipLamports,
  });

  const signer = await generateKeyPairSigner();

  const result = await sender.send({
    signer,
    instructions: [
      getTransferSolInstruction({
        source: signer,
        destination: address('HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe'),
        amount: 1_000n,
      }),
    ],
  });

  if (result.jitoUsed) {
    console.log(`bundle accepted: ${result.bundleId}`);
    const statuses = await jitoRouter.getInflightBundleStatuses([result.bundleId!]);
    console.log(`inflight status: ${statuses[0]?.status ?? 'unknown'}`);
  } else {
    console.log(`block engine unavailable — landed via RPC as ${result.signature}`);
  }

  pool.stop();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
