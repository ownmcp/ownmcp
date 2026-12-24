import { defineConfig, devices } from "@playwright/test";

const port = 4174;

export default defineConfig({
  testDir: "cases",
  testMatch: "*.ts",
  outputDir: "../../target/playwright-interface",
  fullyParallel: true,
  forbidOnly: process.env["CI"] !== undefined,
  reporter: "list",
  use: { ...devices["Desktop Chrome"], viewport: { width: 1120, height: 720 }, baseURL: `http://localhost:${port}` },
  webServer: { command: `bun run build && bun run preview --port ${port}`, cwd: "../..", url: `http://localhost:${port}`, reuseExistingServer: false },
});
