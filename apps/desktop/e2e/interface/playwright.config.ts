import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "cases",
  testMatch: "*.ts",
  outputDir: "../../target/playwright-interface",
  fullyParallel: true,
  forbidOnly: process.env["CI"] !== undefined,
  reporter: "list",
  timeout: 60_000,
  expect: { timeout: 20_000 },
  use: { ...devices["Desktop Chrome"], viewport: { width: 1120, height: 720 }, baseURL: `http://localhost:${process.env["PREVIEW_PORT"]}` },
  webServer: { command: "bun run build && bun run preview", cwd: "../..", wait: { stdout: /localhost:(?<preview_port>\d+)\// } },
});
