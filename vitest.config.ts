import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      // Coverage is measured over the SDK sources only. The barrel file is a
      // pure re-export with no executable logic and is excluded.
      include: ['src/**/*.ts'],
      exclude: ['src/index.ts'],
      // Raised well above the spec's "≥ 85% lines" floor and extended to
      // branches/functions/statements so regressions in any dimension fail CI.
      thresholds: {
        lines: 90,
        functions: 88,
        statements: 90,
        branches: 80,
      },
      reporter: ['text', 'json-summary'],
    },
  },
});
