import { defineConfig } from '@playwright/test';

const PORT = Number(process.env.TEST_PORT || 8090);

export default defineConfig({
  testDir: 'tests/e2e',
  // 11-scale opens 8 browsers; on a small machine it runs out of memory after
  // the other tests, so it only runs on its own: npm run test:scale
  testIgnore: process.env.E2E_SCALE === '1' ? [] : ['**/11-scale.spec.mjs'],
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
  // E2E_EXTERNAL=1: test servers that are already running (e.g. the Docker
  // containers of docker-compose.test.yml) instead of starting them here
  webServer: process.env.E2E_EXTERNAL === '1' ? undefined : [{
    command: 'node server/server.mjs',
    url: `http://localhost:${PORT}/healthz`,
    reuseExistingServer: false,
    env: { PORT: String(PORT), COLLAB_TEST_HOOKS: '1', CONNECT_BURST: '100000', DATA_DIR: 'test-data', MAX_CLIENTS_PER_ROOM: '20',
      HISTORY_INTERVAL_SEC: '1', NEW_ROOMS_PER_HOUR: '0', // every test makes new rooms from one address
      // scripted model (server/ai/mock.mjs); the key must never reach a browser (12-ai)
      AI_PROVIDER: 'mock', ANTHROPIC_API_KEY: 'sk-ant-test-SECRET-never-sent', AI_PRICE: '3,15,3.75,0.3', AI_JPY_PER_USD: '150' },
  }, {
    // second server with capability links (ACCESS_MODE=link), see 10-access
    command: 'node server/server.mjs',
    url: `http://localhost:${PORT + 2}/healthz`,
    reuseExistingServer: false,
    env: { PORT: String(PORT + 2), COLLAB_TEST_HOOKS: '1', CONNECT_BURST: '100000', DATA_DIR: 'test-data-link', NEW_ROOMS_PER_HOUR: '0',
      ACCESS_MODE: 'link', ROOM_SECRET: 'test-secret', AI_PROVIDER: 'mock' },
  }],
});
