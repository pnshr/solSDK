import type { Rpc, SolanaRpcApi } from '@solana/kit';

export interface MockRpcHandlers {
  getSlot?: () => Promise<bigint>;
  getLatestBlockhash?: () => Promise<{ value: { blockhash: string; lastValidBlockHeight: bigint } }>;
  sendTransaction?: (tx: string, config?: unknown) => Promise<string>;
  getRecentPrioritizationFees?: () => Promise<Array<{ slot: bigint; prioritizationFee: bigint }>>;
  getSignatureStatuses?: (
    ids: string[],
    config?: unknown,
  ) => Promise<{ value: Array<{ slot: bigint; confirmationStatus: string | null; err: unknown } | null> }>;
  getBlockHeight?: () => Promise<bigint>;
}

/**
 * Builds an object with the Kit RPC call shape (`rpc.method(...).send()`)
 * backed by plain async handlers.
 */
export function createMockRpc(handlers: MockRpcHandlers): Rpc<SolanaRpcApi> {
  const wrap =
    (name: string, fn?: (...args: any[]) => Promise<any>) =>
    (...args: any[]) => ({
      send: () => {
        if (!fn) return Promise.reject(new Error(`mock rpc method not implemented: ${name}`));
        return fn(...args);
      },
    });
  return {
    getSlot: wrap('getSlot', handlers.getSlot),
    getLatestBlockhash: wrap('getLatestBlockhash', handlers.getLatestBlockhash),
    sendTransaction: wrap('sendTransaction', handlers.sendTransaction),
    getRecentPrioritizationFees: wrap('getRecentPrioritizationFees', handlers.getRecentPrioritizationFees),
    getSignatureStatuses: wrap('getSignatureStatuses', handlers.getSignatureStatuses),
    getBlockHeight: wrap('getBlockHeight', handlers.getBlockHeight),
  } as unknown as Rpc<SolanaRpcApi>;
}

/** 32 zero bytes in base58 — a syntactically valid blockhash for tests. */
export const TEST_BLOCKHASH = '11111111111111111111111111111111';

export function blockhashLifetime() {
  return Promise.resolve({ value: { blockhash: TEST_BLOCKHASH, lastValidBlockHeight: 1_000n } });
}
