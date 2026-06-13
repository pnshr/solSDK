/**
 * Wallet Standard signer + concrete external fee source.
 *
 * Demonstrates two things the basic example does not:
 *   1. Turning a Wallet Standard wallet (Phantom, Solflare, Backpack, …) into a
 *      Kit `TransactionSigner` via `createWalletAdapterSigner`.
 *   2. Wiring a concrete external fee provider (`HeliusFeeSource`) as the
 *      FeeEstimator's secondary source, so priority fees survive an RPC
 *      `getRecentPrioritizationFees` outage.
 *
 * In a browser you would obtain `wallet` + `account` from
 * `@wallet-standard/app` (`getWallets().get()` and `wallet.accounts[0]`). Here
 * we inline a minimal conforming wallet so the example compiles and runs
 * offline up to the point of submission.
 *
 * Run with: npx tsx examples/wallet-send.ts
 */
import { address } from '@solana/kit';
import { getTransferSolInstruction } from '@solana-program/system';
import {
  createTransactionSender,
  createWalletAdapterSigner,
  FeeEstimator,
  HeliusFeeSource,
  loadConfig,
  RpcPool,
  type WalletAccountLike,
  type WalletLike,
} from '../src/index.js';

// --- A minimal Wallet Standard wallet (replace with your injected wallet) ---
const account: WalletAccountLike = {
  address: '96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5',
  chains: ['solana:mainnet'],
  features: ['solana:signTransaction'],
};

const wallet: WalletLike = {
  features: {
    'solana:signTransaction': {
      version: '1.0.0',
      // A real wallet pops its signing UI here and returns the signed bytes.
      signTransaction: async (...inputs: Array<{ transaction: Uint8Array }>) =>
        inputs.map((input) => ({ signedTransaction: input.transaction })),
    },
  },
};

async function main() {
  const config = loadConfig({
    endpoints: ['https://api.mainnet-beta.solana.com'],
  });

  const pool = new RpcPool(config);
  pool.start();

  // Priority fees: RPC p75 first, Helius as the concrete fallback source.
  const feeEstimator = new FeeEstimator({
    pool,
    defaultMicroLamports: config.defaultMicroLamports,
    secondarySource: new HeliusFeeSource({
      rpcUrl: 'https://mainnet.helius-rpc.com/?api-key=YOUR_KEY',
      priorityLevel: 'High',
    }),
  });

  const signer = createWalletAdapterSigner(wallet, account);
  console.log(`wallet signer address: ${signer.address}`);

  const sender = createTransactionSender({
    pool,
    feeEstimator,
    // Opt into confirmation tracking + rebroadcast until 'confirmed'.
    confirmation: { enabled: true, commitment: 'confirmed' },
  });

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

  console.log(`signature   : ${result.signature}`);
  console.log(`confirmed   : ${result.confirmed} (${result.confirmationStatus})`);

  pool.stop();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
