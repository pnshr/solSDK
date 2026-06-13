/**
 * Bridges a Wallet Standard wallet to a Kit `TransactionSigner`.
 *
 * In Wallet Standard, feature IMPLEMENTATIONS live on the Wallet object
 * (`wallet.features['solana:signTransaction']`); `account.features` is only
 * an array of feature-name strings. The adapter therefore takes both the
 * wallet (for the implementation) and the account (for the address).
 *
 * The public parameter types are structural supersets of the official Wallet
 * Standard interfaces, so the adapter accepts ANY conforming wallet — Phantom,
 * Solflare, Backpack, etc. — without coupling to a specific wallet package.
 * The `_walletStandardCompatProof` below is a compile-time assertion (checked
 * by `npm run build`) that the official `@wallet-standard/base` `Wallet` and
 * `WalletAccount` types are assignable to this adapter's inputs; if the
 * official interface ever drifts out of compatibility, the build fails.
 */
import type { Address, TransactionSigner } from '@solana/kit';
import type { Wallet as WalletStandardWallet, WalletAccount as WalletStandardAccount } from '@wallet-standard/base';
import { UnsupportedWalletFeatureError } from '../errors.js';

export const SIGN_TRANSACTION_FEATURE = 'solana:signTransaction';

/** Input/output shape of the Wallet Standard `solana:signTransaction` feature. */
interface SignTransactionFeature {
  version?: string;
  signTransaction(
    ...inputs: Array<{ transaction: Uint8Array; account: WalletAccountLike; chain?: string }>
  ): Promise<ReadonlyArray<{ signedTransaction: Uint8Array }>>;
}

export interface WalletAccountLike {
  /** Base58 account address. */
  address: string;
  chains?: readonly string[];
  /** Feature NAMES only — implementations live on the wallet. */
  features?: readonly string[];
}

export interface WalletLike {
  /** Feature implementations keyed by feature name. */
  features: Record<string, unknown>;
}

/**
 * Compile-time proof that a spec-compliant Wallet Standard wallet/account is
 * accepted by {@link createWalletAdapterSigner}. Never called; exists only so
 * `tsc` rejects any future drift in the input types. (Underscore-prefixed and
 * thus ignored by the unused-vars lint rule.)
 */
const _walletStandardCompatProof = (
  wallet: WalletStandardWallet,
  account: WalletStandardAccount,
): [WalletLike, WalletAccountLike] => [wallet, account];
void _walletStandardCompatProof;

/** Reads a shortvec (compact-u16) length prefix. Returns [value, bytesRead]. */
function readShortVec(bytes: Uint8Array): [number, number] {
  let value = 0;
  let offset = 0;
  for (;;) {
    const byte = bytes[offset];
    if (byte === undefined) throw new Error('truncated shortvec');
    value |= (byte & 0x7f) << (7 * offset);
    offset += 1;
    if ((byte & 0x80) === 0) break;
  }
  return [value, offset];
}

const SIGNATURE_LENGTH = 64;

/**
 * Extracts this signer's 64-byte signature from a wallet response. Wallets
 * return the fully serialized signed transaction (shortvec signature count,
 * then the signatures in signer order, then the message); some return only
 * the raw 64-byte signature — both are handled.
 */
function extractSignature(signedTransaction: Uint8Array, signerIndex: number): Uint8Array {
  if (signedTransaction.length === SIGNATURE_LENGTH) {
    return signedTransaction;
  }
  const [count, prefixLength] = readShortVec(signedTransaction);
  if (signerIndex >= count) {
    throw new Error(`signed transaction carries ${count} signature(s); signer index ${signerIndex} out of range`);
  }
  const start = prefixLength + signerIndex * SIGNATURE_LENGTH;
  const signature = signedTransaction.slice(start, start + SIGNATURE_LENGTH);
  if (signature.length !== SIGNATURE_LENGTH) {
    throw new Error('signed transaction too short to contain the expected signature');
  }
  return signature;
}

/** Serializes a Kit `Transaction` ({ messageBytes, signatures }) to wire bytes. */
function toWireBytes(transaction: { messageBytes: Uint8Array; signatures: Record<string, Uint8Array | null> }): Uint8Array {
  const keys = Object.keys(transaction.signatures);
  if (keys.length > 0x7f) throw new Error('too many signers');
  const wire = new Uint8Array(1 + keys.length * SIGNATURE_LENGTH + transaction.messageBytes.length);
  wire[0] = keys.length; // single-byte shortvec for <= 127 signers
  keys.forEach((key, index) => {
    const signature = transaction.signatures[key];
    if (signature) wire.set(signature, 1 + index * SIGNATURE_LENGTH);
  });
  wire.set(transaction.messageBytes, 1 + keys.length * SIGNATURE_LENGTH);
  return wire;
}

/**
 * Creates a Kit `TransactionSigner` (partial-signer flavor) whose signing
 * method delegates to the wallet's `solana:signTransaction` feature.
 *
 * Throws {@link UnsupportedWalletFeatureError} when the feature is absent
 * from `wallet.features`.
 */
export function createWalletAdapterSigner(wallet: WalletLike, account: WalletAccountLike): TransactionSigner {
  const feature = wallet.features[SIGN_TRANSACTION_FEATURE] as SignTransactionFeature | undefined;
  if (!feature || typeof feature.signTransaction !== 'function') {
    throw new UnsupportedWalletFeatureError(`wallet does not implement ${SIGN_TRANSACTION_FEATURE}`, {
      feature: SIGN_TRANSACTION_FEATURE,
      available: Object.keys(wallet.features),
    });
  }

  // The wallet supplies the address; defer validation to first use rather
  // than rejecting adapters for exotic-but-functional account objects.
  const signerAddress = account.address as Address;
  const chain = account.chains?.[0];

  const signTransactions = async (
    transactions: readonly { messageBytes: Uint8Array; signatures: Record<string, Uint8Array | null> }[],
  ): Promise<readonly Record<string, Uint8Array>[]> => {
    if (transactions.length === 0) return [];
    const inputs = transactions.map((transaction) => ({
      transaction: toWireBytes(transaction),
      account,
      ...(chain ? { chain } : {}),
    }));
    const outputs = await feature.signTransaction(...inputs);
    return transactions.map((transaction, index) => {
      const output = outputs[index];
      if (!output) throw new Error('wallet returned fewer signed transactions than requested');
      const signerIndex = Object.keys(transaction.signatures).indexOf(signerAddress);
      const signature = extractSignature(output.signedTransaction, signerIndex === -1 ? 0 : signerIndex);
      return Object.freeze({ [signerAddress]: signature });
    });
  };

  // Structurally a TransactionPartialSigner; the assertion bridges Kit's
  // branded Transaction/SignatureBytes types to the wire-level view above.
  return { address: signerAddress, signTransactions } as unknown as TransactionSigner;
}
