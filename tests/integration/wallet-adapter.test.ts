import { describe, expect, it } from 'vitest';
import { UnsupportedWalletFeatureError } from '../../src/errors.js';
import { createWalletAdapterSigner } from '../../src/wallet/WalletAdapter.js';

// Mock shapes mandated by the spec: the feature IMPLEMENTATION lives on the
// wallet object; account.features is only an array of feature-name strings.
const signedBytes = new Uint8Array(64).fill(7);

const mockAccount = {
  address: 'Hx9...mock', // base58 string
  publicKey: new Uint8Array(32).fill(1),
  chains: ['solana:mainnet'],
  features: ['solana:signTransaction'], // names only
  label: 'Mock Account',
  icon: undefined,
};

const mockWallet = {
  version: '1.0.0',
  name: 'MockWallet',
  icon: 'data:image/svg+xml;base64,',
  chains: ['solana:mainnet'],
  accounts: [mockAccount],
  features: {
    'solana:signTransaction': {
      version: '1.0.0',
      supportedTransactionVersions: [0],
      signTransaction: async (
        ...inputs: Array<{ transaction: Uint8Array; account: typeof mockAccount; chain?: string }>
      ) => inputs.map(() => ({ signedTransaction: signedBytes })),
    },
  },
};

type PartialSignerShape = {
  address: string;
  signTransactions(
    transactions: readonly { messageBytes: Uint8Array; signatures: Record<string, Uint8Array | null> }[],
  ): Promise<readonly Record<string, Uint8Array>[]>;
};

function builtTransaction() {
  return {
    messageBytes: new Uint8Array([8, 8, 8, 8]),
    signatures: { [mockAccount.address]: null },
  };
}

describe('createWalletAdapterSigner', () => {
  it('returns an object satisfying TransactionSigner (address + signing method)', () => {
    const signer = createWalletAdapterSigner(mockWallet, mockAccount) as unknown as PartialSignerShape;
    expect(signer.address).toBe(mockAccount.address);
    expect(typeof signer.signTransactions).toBe('function');
  });

  it('signing a built message yields signedBytes', async () => {
    const signer = createWalletAdapterSigner(mockWallet, mockAccount) as unknown as PartialSignerShape;
    const [dictionary] = await signer.signTransactions([builtTransaction()]);
    expect(dictionary[mockAccount.address]).toEqual(signedBytes);
  });

  it('passes the serialized wire transaction, account and chain to the wallet feature', async () => {
    const received: Array<{ transaction: Uint8Array; account: unknown; chain?: string }> = [];
    const recordingWallet = {
      ...mockWallet,
      features: {
        'solana:signTransaction': {
          version: '1.0.0',
          signTransaction: async (...inputs: typeof received) => {
            received.push(...inputs);
            return inputs.map(() => ({ signedTransaction: signedBytes }));
          },
        },
      },
    };
    const signer = createWalletAdapterSigner(recordingWallet, mockAccount) as unknown as PartialSignerShape;
    await signer.signTransactions([builtTransaction()]);

    expect(received).toHaveLength(1);
    expect(received[0].account).toBe(mockAccount);
    expect(received[0].chain).toBe('solana:mainnet');
    // wire = shortvec count (1) + one zeroed signature slot + message bytes
    const wire = received[0].transaction;
    expect(wire[0]).toBe(1);
    expect(wire.length).toBe(1 + 64 + 4);
    expect([...wire.slice(1 + 64)]).toEqual([8, 8, 8, 8]);
  });

  it('extracts this signer’s signature when the wallet returns a full signed transaction', async () => {
    const otherAddress = 'OtherSigner...mock';
    const mySignature = new Uint8Array(64).fill(3);
    const otherSignature = new Uint8Array(64).fill(4);
    const fullWire = new Uint8Array(1 + 128 + 2);
    fullWire[0] = 2;
    fullWire.set(otherSignature, 1);
    fullWire.set(mySignature, 1 + 64);
    fullWire.set([9, 9], 1 + 128);
    const wallet = {
      ...mockWallet,
      features: {
        'solana:signTransaction': {
          version: '1.0.0',
          signTransaction: async (...inputs: Array<{ transaction: Uint8Array }>) =>
            inputs.map(() => ({ signedTransaction: fullWire })),
        },
      },
    };
    const signer = createWalletAdapterSigner(wallet, mockAccount) as unknown as PartialSignerShape;
    const [dictionary] = await signer.signTransactions([
      {
        messageBytes: new Uint8Array([9, 9]),
        // signer order in the dictionary mirrors signer order in the message
        signatures: { [otherAddress]: null, [mockAccount.address]: null },
      },
    ]);
    expect(dictionary[mockAccount.address]).toEqual(mySignature);
  });

  it('throws when the wallet returns fewer signed transactions than requested', async () => {
    const stingyWallet = {
      ...mockWallet,
      features: {
        'solana:signTransaction': {
          version: '1.0.0',
          signTransaction: async () => [], // returns nothing
        },
      },
    };
    const signer = createWalletAdapterSigner(stingyWallet, mockAccount) as unknown as PartialSignerShape;
    await expect(signer.signTransactions([builtTransaction()])).rejects.toThrowError(/fewer signed transactions/);
  });

  it('returns an empty dictionary array for an empty input batch', async () => {
    const signer = createWalletAdapterSigner(mockWallet, mockAccount) as unknown as PartialSignerShape;
    await expect(signer.signTransactions([])).resolves.toEqual([]);
  });

  it('signs with a Phantom-shaped wallet (official solana:signTransaction contract)', async () => {
    // Faithful to how Phantom/Solflare/Backpack implement the feature: the
    // wallet returns the FULLY serialized signed transaction (shortvec sig
    // count + signatures + message), not just the raw signature. The adapter
    // must extract this signer's 64-byte signature from it.
    const phantomSignature = new Uint8Array(64).fill(42);
    const message = new Uint8Array([1, 2, 3, 4, 5]);
    const fullSignedTx = new Uint8Array(1 + 64 + message.length);
    fullSignedTx[0] = 1; // shortvec: one signature
    fullSignedTx.set(phantomSignature, 1);
    fullSignedTx.set(message, 1 + 64);

    const phantom = {
      version: '1.0.0',
      name: 'Phantom',
      icon: 'data:image/svg+xml;base64,',
      chains: ['solana:mainnet'],
      accounts: [mockAccount],
      features: {
        'solana:signTransaction': {
          version: '1.0.0',
          supportedTransactionVersions: ['legacy', 0],
          signTransaction: async (...inputs: Array<{ transaction: Uint8Array }>) =>
            inputs.map(() => ({ signedTransaction: fullSignedTx })),
        },
      },
    };

    const signer = createWalletAdapterSigner(phantom, mockAccount) as unknown as PartialSignerShape;
    const [dictionary] = await signer.signTransactions([builtTransaction()]);
    expect(dictionary[mockAccount.address]).toEqual(phantomSignature);
  });

  it('throws UnsupportedWalletFeatureError when the wallet lacks solana:signTransaction', () => {
    const featurelessWallet = { ...mockWallet, features: {} };
    expect(() => createWalletAdapterSigner(featurelessWallet, mockAccount)).toThrowError(
      UnsupportedWalletFeatureError,
    );
    try {
      createWalletAdapterSigner(featurelessWallet, mockAccount);
    } catch (error) {
      expect((error as UnsupportedWalletFeatureError).details).toEqual({
        feature: 'solana:signTransaction',
        available: [],
      });
    }
  });
});
