#!/usr/bin/env node
/**
 * Diagnostics CLI (commander):
 *
 *   diagnostics health                      — endpoint health, latency, slot lag, circuit state
 *   diagnostics metrics                     — dump current metric values as a table
 *   diagnostics tx-status <signature|bundleId> — resolve via RPC or Jito getBundleStatuses
 *   diagnostics fees                        — FeeEstimator output and which source won
 *
 * All subcommands accept `--config <path>` (JSON file) and `--json`.
 * Command handlers are exported with injectable dependencies so they are unit
 * testable without network access.
 */
import { Command } from 'commander';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import pino from 'pino';
import type { Rpc, SolanaRpcApi } from '@solana/kit';
import { AggregationTemporality, InMemoryMetricExporter, MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { loadConfig, type Config, type ConfigInput } from '../config.js';
import type { Logger } from '../logger.js';
import { Metrics, METER_NAME } from '../observability/Metrics.js';
import { RpcPool } from '../rpc/RpcPool.js';
import { FeeEstimator } from '../transaction/FeeEstimator.js';
import { JitoRouter, type FetchLike } from '../transaction/JitoRouter.js';

export interface CliDeps {
  /** Test seam forwarded to RpcPool. */
  rpcFactory?: (endpoint: string) => Rpc<SolanaRpcApi>;
  /** Test seam forwarded to JitoRouter. */
  fetchFn?: FetchLike;
  /** Output sink; defaults to console.log. */
  out?: (line: string) => void;
  /** Test seam bypassing config file IO. */
  configOverride?: ConfigInput;
  logger?: Logger;
}

export interface CommonOptions {
  config?: string;
  json?: boolean;
}

const DEFAULT_CONFIG_PATH = './resilience.config.json';

export function readCliConfig(path: string | undefined, deps: CliDeps): Config {
  if (deps.configOverride) return loadConfig(deps.configOverride);
  const resolved = path ?? DEFAULT_CONFIG_PATH;
  let raw: string;
  try {
    raw = readFileSync(resolved, 'utf8');
  } catch {
    throw new Error(`cannot read config file "${resolved}" — pass --config <path> pointing at a JSON config`);
  }
  return loadConfig(JSON.parse(raw) as ConfigInput);
}

/** JSON.stringify that survives bigint values. */
function toJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => (typeof v === 'bigint' ? v.toString() : v), 2);
}

function printTable(out: (line: string) => void, rows: Array<Record<string, unknown>>): void {
  if (rows.length === 0) {
    out('(no data)');
    return;
  }
  const columns = Object.keys(rows[0]);
  const widths = columns.map((col) => Math.max(col.length, ...rows.map((row) => String(row[col] ?? '').length)));
  out(columns.map((col, i) => col.padEnd(widths[i])).join('  '));
  out(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const row of rows) {
    out(columns.map((col, i) => String(row[col] ?? '').padEnd(widths[i])).join('  '));
  }
}

function buildPool(config: Config, deps: CliDeps, metrics?: Metrics): RpcPool {
  return new RpcPool(config, { rpcFactory: deps.rpcFactory, logger: deps.logger, metrics });
}

export async function healthCommand(opts: CommonOptions, deps: CliDeps = {}): Promise<void> {
  const out = deps.out ?? console.log;
  const config = readCliConfig(opts.config, deps);
  const pool = buildPool(config, deps);
  try {
    const snapshots = await pool.healthChecker.runCycle();
    const rows = snapshots.map((snapshot) => ({
      endpoint: snapshot.endpoint,
      healthy: snapshot.healthy,
      latencyMs: snapshot.latencyMs,
      slotLag: snapshot.slotLag,
      circuit: pool.loadBalancer.getCircuitState(snapshot.endpoint),
      error: snapshot.error ?? '',
    }));
    if (opts.json) out(toJson(rows));
    else printTable(out, rows);
  } finally {
    pool.stop();
  }
}

export async function metricsCommand(opts: CommonOptions, deps: CliDeps = {}): Promise<void> {
  const out = deps.out ?? console.log;
  const config = readCliConfig(opts.config, deps);
  // The CLI runs in its own process, so it has no live metrics from the host
  // application. It wires a local in-memory provider, performs one health
  // cycle and one fee estimate to exercise the pipeline, then dumps every
  // recorded instrument value.
  const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 2 ** 30 });
  const provider = new MeterProvider({ readers: [reader] });
  const metrics = new Metrics(provider.getMeter(METER_NAME));
  const pool = buildPool(config, deps, metrics);
  try {
    await pool.healthChecker.runCycle();
    const estimator = new FeeEstimator({
      pool,
      defaultMicroLamports: config.defaultMicroLamports,
      logger: deps.logger,
      metrics,
    });
    await estimator.estimate().catch(() => undefined);
    await provider.forceFlush();
    const rows: Array<Record<string, unknown>> = [];
    for (const resourceMetrics of exporter.getMetrics()) {
      for (const scope of resourceMetrics.scopeMetrics) {
        for (const metric of scope.metrics) {
          for (const dp of metric.dataPoints) {
            const value = typeof dp.value === 'object' && dp.value !== null ? (dp.value as { sum?: number }).sum : dp.value;
            rows.push({
              metric: metric.descriptor.name,
              labels: Object.entries(dp.attributes)
                .map(([k, v]) => `${k}=${String(v)}`)
                .join(','),
              value,
            });
          }
        }
      }
    }
    if (opts.json) out(toJson(rows));
    else printTable(out, rows);
  } finally {
    pool.stop();
    await provider.shutdown();
  }
}

const BUNDLE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function txStatusCommand(id: string, opts: CommonOptions, deps: CliDeps = {}): Promise<void> {
  const out = deps.out ?? console.log;
  const config = readCliConfig(opts.config, deps);
  // Jito bundle ids are UUIDs; anything else is treated as a base58
  // transaction signature and resolved via RPC.
  if (BUNDLE_ID_PATTERN.test(id)) {
    const router = new JitoRouter({
      blockEngineUrl: config.blockEngineUrl,
      tipAccountsTtlMs: config.tipAccountsTtlMs,
      fetchFn: deps.fetchFn,
      logger: deps.logger,
    });
    const statuses = await router.getBundleStatuses([id]);
    if (opts.json) out(toJson({ kind: 'bundle', statuses }));
    else if (statuses.length === 0) out(`bundle ${id}: not found`);
    else out(`bundle ${id}: ${statuses[0].confirmation_status} (slot ${statuses[0].slot})`);
    return;
  }
  const pool = buildPool(config, deps);
  try {
    const rpc = await pool.getConnection();
    const { value } = await rpc.getSignatureStatuses([id as never], { searchTransactionHistory: true }).send();
    const status = value[0];
    if (opts.json) out(toJson({ kind: 'signature', status }));
    else if (!status) out(`signature ${id}: not found`);
    else out(`signature ${id}: ${status.confirmationStatus ?? 'processed'} (slot ${status.slot}${status.err ? `, err: ${toJson(status.err)}` : ''})`);
  } finally {
    pool.stop();
  }
}

export async function feesCommand(opts: CommonOptions, deps: CliDeps = {}): Promise<void> {
  const out = deps.out ?? console.log;
  const config = readCliConfig(opts.config, deps);
  const pool = buildPool(config, deps);
  try {
    const estimator = new FeeEstimator({
      pool,
      defaultMicroLamports: config.defaultMicroLamports,
      logger: deps.logger,
    });
    const estimate = await estimator.estimate();
    if (opts.json) {
      out(toJson(estimate));
    } else {
      out(`priority fee : ${estimate.microLamports} micro-lamports`);
      out(`compute units: ${estimate.computeUnitLimit}`);
      out(`source       : ${estimate.source}`);
    }
  } finally {
    pool.stop();
  }
}

export function buildProgram(deps: CliDeps = {}): Command {
  const program = new Command('diagnostics').description('solana-resilience-sdk diagnostics');

  const withCommon = (command: Command) =>
    command
      .option('--config <path>', `config JSON file (default ${DEFAULT_CONFIG_PATH})`)
      .option('--json', 'output JSON instead of a table');

  withCommon(program.command('health').description('per-endpoint health, latency, slot lag and circuit state')).action(
    (opts: CommonOptions) => healthCommand(opts, deps),
  );
  withCommon(program.command('metrics').description('dump current metric values as a table')).action(
    (opts: CommonOptions) => metricsCommand(opts, deps),
  );
  withCommon(
    program
      .command('tx-status')
      .argument('<id>', 'transaction signature or Jito bundle id')
      .description('resolve a signature via RPC or a bundle id via Jito'),
  ).action((id: string, opts: CommonOptions) => txStatusCommand(id, opts, deps));
  withCommon(program.command('fees').description('show the FeeEstimator output and which source won')).action(
    (opts: CommonOptions) => feesCommand(opts, deps),
  );

  return program;
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const logger = pino({ level: process.env.LOG_LEVEL ?? 'silent' });
  buildProgram({ logger }).parseAsync(process.argv).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
