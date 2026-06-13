/**
 * Real Wallet Standard discovery + concrete external fee source.
 *
 * This is the genuine browser integration path: it discovers installed wallets
 * with `@wallet-standard/app`'s `getWallets()` — the same registry Phantom,
 * Solflare and Backpack register themselves into — picks one exposing the
 * `solana:signTransaction` feature, and turns its account into a Kit
 * `TransactionSigner` via `createWalletAdapterSigner`.
 *
 * Because `getWallets().get()` returns the official `Wallet` type and
 * `wallet.accounts[0]` the official `WalletAccount` type, this file flowing
 * those values into `createWalletAdapterSigner` is a compile-time proof
 * (enforced by `npm run typecheck:examples`) that the adapter accepts any
 * spec-compliant major wallet — no mock required.
 *
 * In Node there are no injected wallets, so `main` prints guidance and exits;
 * run the same code in a browser bundle (Vite/Next) with Phantom installed to
 * see it sign for real.
 *
 * Run with: npx tsx examples/wallet-send.ts
 */
import { getWallets } from '@wallet-standard/app';
import type { Wallet, WalletAccount } from '@wallet-standard/base';
import { address } from '@solana/kit';
import { getTransferSolInstruction } from '@solana-program/system';
import {
  createTransactionSender,
  createWalletAdapterSigner,
  FeeEstimator,
  HeliusFeeSource,
  loadConfig,
  RpcPool,
  SIGN_TRANSACTION_FEATURE,
} from '../src/index.js';

/** Finds the first discovered wallet that can sign Solana transactions. */
function findSigningWallet(): { wallet: Wallet; account: WalletAccount } | undefined {
  for (const wallet of getWallets().get()) {
    if (!(SIGN_TRANSACTION_FEATURE in wallet.features)) continue;
    const account = wallet.accounts.find((a) => a.features.includes(SIGN_TRANSACTION_FEATURE)) ?? wallet.accounts[0];
    if (account) return { wallet, account };
  }
  return undefined;
}

async function main() {
  const discovered = findSigningWallet();
  if (!discovered) {
    console.log('No Wallet Standard wallet found. Run this in a browser with Phantom/Solflare/Backpack installed.');
    console.log('The discovery + signer wiring below is what executes there:');
    console.log('  const { wallet, account } = findSigningWallet()!;');
    console.log('  const signer = createWalletAdapterSigner(wallet, account);');
    return;
  }

  const config = loadConfig({ endpoints: ['https://api.mainnet-beta.solana.com'] });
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

  // Official Wallet types flow straight into the adapter — the compatibility proof.
  const signer = createWalletAdapterSigner(discovered.wallet, discovered.account);
  console.log(`signing with ${discovered.wallet.name}: ${signer.address}`);

  const sender = createTransactionSender({
    pool,
    feeEstimator,
    // Block until confirmed; rebuild with a fresh blockhash up to twice on expiry.
    confirmation: { enabled: true, commitment: 'confirmed' },
    maxBlockhashRebuilds: 2,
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

  console.log(`signature : ${result.signature}`);
  console.log(`confirmed : ${result.confirmed} (${result.confirmationStatus}), rebuilds: ${result.rebuilds}`);

  pool.stop();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
