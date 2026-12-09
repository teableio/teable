import { defineConfig, configDefaults } from 'vitest/config';

const testFiles = ['./src/**/*.{test,spec}.{js,ts}'];
const isCI = Boolean(process.env.CI);
// The formula matrix builds tables with hundreds of formula fields in beforeAll. On GitHub-hosted
// runners that took 36–147 s in December 2026, depending on the runner's speed, so CI allows 300 s.
// Under the Sonar coverage runner (SONAR_COVERAGE_RUN), V8 instrumentation makes it slower still.
const coverageRun = process.env.SONAR_COVERAGE_RUN === '1';
const resolveHookTimeout = (): number => {
  if (coverageRun) return 600_000;
  if (isCI) return 300_000;
  return 120_000;
};

export default defineConfig({
  resolve: {
    conditions: ['@teable/source'],
  },
  ssr: {
    resolve: {
      conditions: ['@teable/source'],
      externalConditions: ['@teable/source'],
    },
  },
  cacheDir: '../../../.cache/vitest/v2-formula-sql-pg',
  test: {
    globals: true,
    environment: 'node',
    setupFiles: ['./src/testkit/vitest.setup.ts'],
    testTimeout: coverageRun ? 600_000 : 120000,
    hookTimeout: resolveHookTimeout(),
    passWithNoTests: true,
    typecheck: {
      enabled: false,
    },
    pool: 'forks',
    isolate: false,
    fileParallelism: !isCI,
    maxWorkers: isCI ? 1 : undefined,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.{js,ts}'],
    },
    clearMocks: true,
    mockReset: true,
    restoreMocks: true,
    include: testFiles,
    exclude: [...configDefaults.exclude, '**/.next/**'],
  },
});
