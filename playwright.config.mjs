import { defineConfig } from '@playwright/test';

const PORT = Number(process.env.TEST_PORT || 8090);

export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 120_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'test-report' }]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    // Uses the installed Google Chrome. Set PW_CHANNEL= (empty) to use Playwright's Chromium.
    channel: process.env.PW_CHANNEL ?? 'chrome',
    viewport: { width: 1280, height: 800 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  webServer: {
    command: 'node server/server.mjs',
    url: `http://localhost:${PORT}/healthz`,
    reuseExistingServer: false,
    env: { PORT: String(PORT), COLLAB_TEST_HOOKS: '1', DATA_DIR: 'test-data', MAX_CLIENTS_PER_ROOM: '20' },
  },
});
