/**
 * Custom OpenTelemetry {@link PushMetricExporter} that converts metric data
 * points into DogStatsD datagrams and ships them over UDP via `node:dgram` —
 * no Datadog agent library dependency.
 *
 * Mapping (one datagram per data point):
 * - monotonic sum (counter)      → `name:value|c|#tag:value,...`
 * - histogram                    → `name:value|h|#tag:value,...` (value = avg = sum/count)
 * - gauge / non-monotonic sum    → `name:value|g|#tag:value,...`
 *
 * Delta temporality is selected for every instrument so counter values are
 * per-interval increments, which is what StatsD `|c` expects.
 */
import { createSocket } from 'node:dgram';
import type { Attributes } from '@opentelemetry/api';
import { ExportResultCode, type ExportResult } from '@opentelemetry/core';
import {
  AggregationTemporality,
  DataPointType,
  type Histogram as HistogramPoint,
  type PushMetricExporter,
  type ResourceMetrics,
} from '@opentelemetry/sdk-metrics';
import { noopLogger, type Logger } from '../logger.js';

/** Minimal surface of `dgram.Socket` used here; injectable for tests. */
export interface UdpSocketLike {
  send(msg: string | Uint8Array, port: number, address: string, callback?: (error: Error | null) => void): void;
  close(): void;
}

export interface DatadogStatsDExporterOptions {
  host?: string;
  port?: number;
  /** Prepended verbatim to every metric name, e.g. `myapp.`. */
  prefix?: string;
  /** Test seam; defaults to a real `node:dgram` UDP4 socket. */
  socket?: UdpSocketLike;
  logger?: Logger;
}

function formatTags(attributes: Attributes): string {
  const entries = Object.entries(attributes);
  if (entries.length === 0) return '';
  const tags = entries.map(([key, value]) => `${key}:${String(value)}`).join(',');
  return `|#${tags}`;
}

export class DatadogStatsDExporter implements PushMetricExporter {
  private readonly host: string;
  private readonly port: number;
  private readonly prefix: string;
  private readonly socket: UdpSocketLike;
  private readonly logger: Logger;
  private isShutdown = false;

  constructor(options: DatadogStatsDExporterOptions = {}) {
    this.host = options.host ?? '127.0.0.1';
    this.port = options.port ?? 8125;
    this.prefix = options.prefix ?? '';
    this.socket = options.socket ?? createSocket('udp4');
    this.logger = options.logger ?? noopLogger;
  }

  selectAggregationTemporality(): AggregationTemporality {
    return AggregationTemporality.DELTA;
  }

  export(resourceMetrics: ResourceMetrics, resultCallback: (result: ExportResult) => void): void {
    if (this.isShutdown) {
      resultCallback({ code: ExportResultCode.FAILED, error: new Error('exporter is shut down') });
      return;
    }
    try {
      for (const scope of resourceMetrics.scopeMetrics) {
        for (const metric of scope.metrics) {
          const name = `${this.prefix}${metric.descriptor.name}`;
          switch (metric.dataPointType) {
            case DataPointType.SUM: {
              const typeSuffix = metric.isMonotonic ? 'c' : 'g';
              for (const dp of metric.dataPoints) {
                this.emit(`${name}:${dp.value}|${typeSuffix}${formatTags(dp.attributes)}`);
              }
              break;
            }
            case DataPointType.GAUGE: {
              for (const dp of metric.dataPoints) {
                this.emit(`${name}:${dp.value}|g${formatTags(dp.attributes)}`);
              }
              break;
            }
            case DataPointType.HISTOGRAM: {
              for (const dp of metric.dataPoints) {
                const value = dp.value as HistogramPoint;
                // DogStatsD histograms expect raw samples, but OTel delivers
                // aggregated points; the per-interval average is the most
                // faithful single value.
                const avg = value.count > 0 ? value.sum! / value.count : 0;
                this.emit(`${name}:${avg}|h${formatTags(dp.attributes)}`);
              }
              break;
            }
            default:
              // Exponential histograms are not produced by this SDK's
              // instruments; skip rather than fail the whole batch.
              this.logger.warn({ name, dataPointType: metric.dataPointType }, 'unsupported data point type');
          }
        }
      }
      resultCallback({ code: ExportResultCode.SUCCESS });
    } catch (error) {
      resultCallback({ code: ExportResultCode.FAILED, error: error as Error });
    }
  }

  private emit(datagram: string): void {
    this.socket.send(datagram, this.port, this.host, (error) => {
      if (error) {
        this.logger.warn({ err: error.message }, 'failed to send DogStatsD datagram');
      }
    });
  }

  forceFlush(): Promise<void> {
    // UDP sends are fire-and-forget; nothing is buffered in this exporter.
    return Promise.resolve();
  }

  shutdown(): Promise<void> {
    if (!this.isShutdown) {
      this.isShutdown = true;
      this.socket.close();
    }
    return Promise.resolve();
  }
}
