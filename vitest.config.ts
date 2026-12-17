import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    exclude: ['tests/**/*.playwright.spec.ts', 'node_modules/**', 'static/**'],
    environment: 'node',
    globals: false,
    testTimeout: 15000
  }
});
