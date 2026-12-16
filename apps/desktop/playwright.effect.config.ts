import { defineConfig, devices } from "@playwright/test";

const viewport = { width: 1120, height: 720 };
const userAgent = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko)";

export default defineConfig({
  testDir: "e2e-effect",
  testMatch: "*.e2e.ts",
  outputDir: "target/playwright-effect",
  fullyParallel: true,
  forbidOnly: process.env["CI"] !== undefined,
  reporter: "list",
  use: { baseURL: "http://localhost:4174" },
  projects: [
    { name: "webkit", use: { ...devices["Desktop Safari"], viewport, userAgent } },
    { name: "chromium", use: { ...devices["Desktop Chrome"], viewport, userAgent } },
  ],
  webServer: { command: "bun run build:effect && bunx vite preview --config vite.effect.config.ts", url: "http://localhost:4174", reuseExistingServer: false },
});
