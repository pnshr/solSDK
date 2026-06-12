/**
 * One-call observability wiring for the SDK. Builds a `MeterProvider` with a
 * `PeriodicExportingMetricReader` per configured backend (OTLP gRPC and/or
 * DogStatsD) and registers it as the global meter provider so the
 * provider-agnostic instruments in `Metrics.ts` start recording into it.
 */
import { metrics } from '@opentelemetry/api';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-grpc';
import { MeterProvider, PeriodicExportingMetricReader, type MetricReader } from '@opentelemetry/sdk-metrics';
import type { ObservabilityConfig } from '../config.js';
import { DatadogStatsDExporter, type UdpSocketLike } from './DatadogStatsDExporter.js';
import { noopLogger, type Logger } from '../logger.js';

export interface InitObservabilityOverrides {
  /** Test seam forwarded to {@link DatadogStatsDExporter}. */
  datadogSocket?: UdpSocketLike;
  logger?: Logger;
}

export function initObservability(
  config: { observability: ObservabilityConfig },
  overrides: InitObservabilityOverrides = {},
): MeterProvider {
  const logger = overrides.logger ?? noopLogger;
  const readers: MetricReader[] = [];

  const { otlp, datadog } = config.observability;

  if (otlp) {
    readers.push(
      new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter(otlp.endpoint ? { url: otlp.endpoint } : {}),
        exportIntervalMillis: otlp.exportIntervalMs ?? 60_000,
      }),
    );
  }

  if (datadog) {
    readers.push(
      new PeriodicExportingMetricReader({
        exporter: new DatadogStatsDExporter({
          host: datadog.host,
          port: datadog.port,
          prefix: datadog.prefix,
          socket: overrides.datadogSocket,
          logger,
        }),
        exportIntervalMillis: datadog.exportIntervalMs ?? 10_000,
      }),
    );
  }

  const provider = new MeterProvider({ readers });
  metrics.setGlobalMeterProvider(provider);
  logger.info({ otlp: Boolean(otlp), datadog: Boolean(datadog) }, 'observability initialized');
  return provider;
}
