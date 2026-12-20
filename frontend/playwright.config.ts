import fs from 'node:fs';
import { defineConfig } from '@playwright/test';

const chromePath = fs.existsSync('/usr/bin/google-chrome')
  ? '/usr/bin/google-chrome'
  : undefined;

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 120_000,
  expect: {
    timeout: 15_000,
  },
  reporter: [['list']],
  use: {
    baseURL: process.env.DOGEAR_QA_URL ?? 'http://127.0.0.1:8080',
    headless: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    launchOptions: chromePath
      ? {
          executablePath: chromePath,
          args: ['--no-sandbox', '--disable-dev-shm-usage'],
        }
      : undefined,
  },
});
