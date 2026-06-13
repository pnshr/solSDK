# Wallet integration

The SDK integrates with browser wallets through the [Wallet Standard](https://github.com/wallet-standard/wallet-standard) — the interface Phantom, Solflare, Backpack, Glow and every other modern Solana wallet implement. `createWalletAdapterSigner(wallet, account)` turns such a wallet into a Kit `TransactionSigner`.

## Why this works for *any* major wallet

`createWalletAdapterSigner` accepts the official `@wallet-standard/base` `Wallet` and `WalletAccount` types. This is enforced two ways:

1. **Compile-time proof in the SDK** — `src/wallet/WalletAdapter.ts` contains `_walletStandardCompatProof`, a type-level assertion that the official `Wallet`/`WalletAccount` are assignable to the adapter's inputs. If a future change broke compatibility, `npm run build` would fail.
2. **Compile-time proof in the example** — `examples/wallet-send.ts` discovers wallets with `@wallet-standard/app`'s `getWallets()` (which returns the official `Wallet` type) and feeds them straight into `createWalletAdapterSigner`. `npm run typecheck:examples` fails if that assignment stops type-checking.

Because Phantom, Solflare and Backpack all register `Wallet` objects conforming to this interface, anything that type-checks against the official type works with them by construction. The runtime behavior against the real feature contract (the wallet returns a fully serialized signed transaction, from which the adapter extracts this signer's signature) is covered by `tests/integration/wallet-adapter.test.ts` — including a Phantom-shaped fixture.

## Browser usage (Phantom / Solflare / Backpack)

```ts
import { getWallets } from '@wallet-standard/app';
import { createWalletAdapterSigner, SIGN_TRANSACTION_FEATURE } from 'solana-resilience-sdk';

// 1. Discover an installed wallet that can sign Solana transactions.
const wallet = getWallets().get().find((w) => SIGN_TRANSACTION_FEATURE in w.features);
if (!wallet) throw new Error('No Solana wallet found — install Phantom, Solflare, or Backpack.');

// 2. Connect to get accounts (uses the standard:connect feature), then pick one.
await (wallet.features['standard:connect'] as { connect(): Promise<unknown> }).connect();
const account = wallet.accounts[0];

// 3. Build a Kit signer and hand it to the SDK exactly like a keypair signer.
const signer = createWalletAdapterSigner(wallet, account);
```

See `examples/wallet-send.ts` for the full flow wired to `RpcPool` + `createTransactionSender`.

## Manual verification checklist

To verify against a real wallet end-to-end (requires a browser and a funded account):

1. Bundle `examples/wallet-send.ts` with Vite or Next.js and serve it over `https://localhost`.
2. Install Phantom (or Solflare/Backpack) and switch it to devnet.
3. Load the page; the wallet's signing popup should appear when `send` is called.
4. Approve; confirm the returned `signature` resolves on an explorer at devnet.

This step is intentionally **not** part of CI: it needs a real browser extension and human approval, which cannot run headless. The type-level proofs above guarantee interface compatibility; this checklist confirms the live popup-to-confirmation path.
