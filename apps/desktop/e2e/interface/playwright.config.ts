import { defineConfig, devices } from "@playwright/test";
import { server } from "../server.ts";

export default defineConfig({
  testDir: "cases",
  testMatch: "*.ts",
  outputDir: "../../target/playwright-interface",
  fullyParallel: true,
  forbidOnly: process.env["CI"] !== undefined,
  reporter: "list",
  timeout: 60_000,
  expect: { timeout: 20_000 },
  use: { ...devices["Desktop Chrome"], viewport: { width: 1120, height: 720 }, baseURL: `http://localhost:${process.env["RELEASE_PORT"]}` },
  webServer: { ...server("RELEASE_PORT", "bun run build && bun run preview"), cwd: "../.." },
});
