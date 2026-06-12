import { describe, expect, it } from 'vitest';
import {
  buildProgram,
  feesCommand,
  healthCommand,
  metricsCommand,
  txStatusCommand,
  type CliDeps,
} from '../../../src/cli/diagnostics.js';
import type { FetchLike } from '../../../src/transaction/JitoRouter.js';
import { createMockRpc, type MockRpcHandlers } from '../../helpers/mocks.js';

const FEES_FIXTURE = [
  { slot: 1n, prioritizationFee: 100n },
  { slot: 2n, prioritizationFee: 400n },
  { slot: 3n, prioritizationFee: 200n },
  { slot: 4n, prioritizationFee: 300n },
];

function deps(handlers: MockRpcHandlers, extra: Partial<CliDeps> = {}) {
  const lines: string[] = [];
  const cliDeps: CliDeps = {
    configOverride: { endpoints: ['http://x', 'http://y'] },
    rpcFactory: () => createMockRpc(handlers),
    out: (line) => lines.push(line),
    ...extra,
  };
  return { lines, cliDeps };
}

describe('diagnostics health', () => {
  it('reports per-endpoint health, latency, slot lag and circuit state as JSON', async () => {
    const { lines, cliDeps } = deps({ getSlot: () => Promise.resolve(123n) });
    await healthCommand({ json: true }, cliDeps);
    const rows = JSON.parse(lines.join('\n')) as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ endpoint: 'http://x', healthy: true, slotLag: 0, circuit: 'CLOSED' });
  });

  it('renders a table by default and surfaces probe errors', async () => {
    const { lines, cliDeps } = deps({ getSlot: () => Promise.reject(new Error('connect ECONNREFUSED')) });
    await healthCommand({}, cliDeps);
    const output = lines.join('\n');
    expect(output).toContain('endpoint');
    expect(output).toContain('circuit');
    expect(output).toContain('connect ECONNREFUSED');
  });
});

describe('diagnostics fees', () => {
  it('shows the estimate and which source won', async () => {
    const { lines, cliDeps } = deps({
      getSlot: () => Promise.resolve(1n),
      getRecentPrioritizationFees: () => Promise.resolve(FEES_FIXTURE),
    });
    await feesCommand({ json: true }, cliDeps);
    const estimate = JSON.parse(lines.join('\n')) as Record<string, unknown>;
    expect(estimate.microLamports).toBe('300');
    expect(estimate.source).toBe('rpc-p75');
  });

  it('prints a human-readable block without --json', async () => {
    const { lines, cliDeps } = deps({
      getRecentPrioritizationFees: () => Promise.resolve(FEES_FIXTURE),
    });
    await feesCommand({}, cliDeps);
    expect(lines.some((l) => l.includes('300 micro-lamports'))).toBe(true);
    expect(lines.some((l) => l.includes('rpc-p75'))).toBe(true);
  });
});

describe('diagnostics tx-status', () => {
  it('resolves a base58 signature via RPC', async () => {
    const { lines, cliDeps } = deps({
      getSignatureStatuses: () =>
        Promise.resolve({ value: [{ slot: 321n, confirmationStatus: 'confirmed', err: null }] }),
    });
    await txStatusCommand('5VERYrealLookingSignature', {}, cliDeps);
    expect(lines.join('\n')).toContain('confirmed');
  });

  it('resolves a UUID bundle id via Jito getBundleStatuses', async () => {
    const bundleId = '123e4567-e89b-42d3-a456-426614174000';
    const fetchFn: FetchLike = (_url, init) => {
      const body = JSON.parse(init.body) as { method: string; id: number };
      expect(body.method).toBe('getBundleStatuses');
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              value: [
                { bundle_id: bundleId, transactions: [], slot: 99, confirmation_status: 'finalized', err: null },
              ],
            },
          }),
      });
    };
    const { lines, cliDeps } = deps({}, { fetchFn });
    await txStatusCommand(bundleId, {}, cliDeps);
    expect(lines.join('\n')).toContain('finalized');
  });
});

describe('diagnostics metrics', () => {
  it('dumps recorded metric values', async () => {
    const { lines, cliDeps } = deps({
      getSlot: () => Promise.resolve(7n),
      getRecentPrioritizationFees: () => Promise.resolve(FEES_FIXTURE),
    });
    await metricsCommand({ json: true }, cliDeps);
    const rows = JSON.parse(lines.join('\n')) as Array<{ metric: string }>;
    const names = rows.map((row) => row.metric);
    expect(names).toContain('rpc_request_total');
    expect(names).toContain('rpc_latency_ms');
    expect(names).toContain('priority_fee_microlamports');
  });
});

describe('buildProgram', () => {
  it('wires the four subcommands with --config and --json options', async () => {
    const { lines, cliDeps } = deps({
      getRecentPrioritizationFees: () => Promise.resolve(FEES_FIXTURE),
    });
    const program = buildProgram(cliDeps);
    expect(program.commands.map((c) => c.name()).sort()).toEqual(['fees', 'health', 'metrics', 'tx-status']);
    await program.parseAsync(['node', 'diagnostics', 'fees', '--json']);
    const estimate = JSON.parse(lines.join('\n')) as Record<string, unknown>;
    expect(estimate.source).toBe('rpc-p75');
  });

  it('fails with a helpful error when the config file is missing', async () => {
    await expect(healthCommand({ config: './definitely-missing.json' }, {})).rejects.toThrowError(
      /cannot read config file/,
    );
  });
});
