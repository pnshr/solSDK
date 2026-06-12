/**
 * Minimal end-to-end usage: pool two RPC endpoints, estimate priority fees,
 * and send a SOL transfer with automatic retry and rebroadcast.
 *
 * Run with: npx tsx examples/basic-send.ts
 */
import { address, generateKeyPairSigner } from '@solana/kit';
import { getTransferSolInstruction } from '@solana-program/system';
import {
  createTransactionSender,
  FeeEstimator,
  loadConfig,
  RpcPool,
} from '../src/index.js';

async function main() {
  const config = loadConfig({
    endpoints: ['https://api.mainnet-beta.solana.com', 'https://solana-rpc.publicnode.com'],
    maxRetries: 3,
  });

  const pool = new RpcPool(config);
  pool.start(); // periodic health checks + circuit breakers

  const feeEstimator = new FeeEstimator({ pool, defaultMicroLamports: config.defaultMicroLamports });
  const sender = createTransactionSender({
    pool,
    feeEstimator,
    maxRetries: config.maxRetries,
    retryBaseMs: config.retryBaseMs,
  });

  // Demo signer — replace with your own key or a wallet adapter signer.
  const signer = await generateKeyPairSigner();

  const result = await sender.send({
    signer,
    instructions: [
      getTransferSolInstruction({
        source: signer,
        destination: address('96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5'),
        amount: 1_000n, // lamports
      }),
    ],
  });

  console.log(`signature: ${result.signature}`);
  console.log(`attempts : ${result.attempts}`);

  pool.stop();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
