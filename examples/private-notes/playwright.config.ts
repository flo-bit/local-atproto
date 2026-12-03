import { defineConfig, devices } from '@playwright/test';

// Set E2E_PORT to move off a port another process holds. A running server is never reused:
// it could be another checkout's.
const port = Number(process.env.E2E_PORT) || 4173;

export default defineConfig({
	testDir: './e2e',
	fullyParallel: false,
	// Three engines against one dev server: more workers only make it flaky on a busy machine.
	workers: 2,
	retries: process.env.CI ? 2 : 0,
	reporter: process.env.CI ? 'github' : 'list',
	// Generous: the suite shares this machine with other work.
	expect: { timeout: 15_000 },
	use: {
		baseURL: `http://127.0.0.1:${port}`,
		trace: 'retain-on-failure'
	},
	projects: [
		{ name: 'chromium', use: { ...devices['Desktop Chrome'] } },
		{ name: 'firefox', use: { ...devices['Desktop Firefox'] } },
		{ name: 'webkit', use: { ...devices['Desktop Safari'] } }
	],
	webServer: {
		// --force: Vite caches the pre-bundled workspace packages and would serve a stale build.
		command: `pnpm dev --force --host 127.0.0.1 --port ${port}`,
		url: `http://127.0.0.1:${port}`,
		reuseExistingServer: false,
		timeout: 120_000
	}
});
