/**
 * Minimal structural logger interface. `pino.Logger` satisfies it, so callers
 * inject their pino instance via constructors (the SDK never creates a
 * module-level logger). When nothing is injected, the no-op logger is used.
 */
export type LogFn = (obj: unknown, msg?: string) => void;

export interface Logger {
  debug: LogFn;
  info: LogFn;
  warn: LogFn;
  error: LogFn;
}

const noop: LogFn = () => undefined;

export const noopLogger: Logger = {
  debug: noop,
  info: noop,
  warn: noop,
  error: noop,
};
