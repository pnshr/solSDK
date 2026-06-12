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
      thresholds: {
        lines: 85,
      },
      reporter: ['text', 'json-summary'],
    },
  },
});
