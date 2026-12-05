import { defineConfig, devices } from "@playwright/test";

const viewport = { width: 1120, height: 720 };

export default defineConfig({
  testDir: "e2e",
  testMatch: "*.e2e.ts",
  outputDir: "target/playwright",
  fullyParallel: true,
  forbidOnly: process.env["CI"] !== undefined,
  reporter: "list",
  use: { baseURL: "http://localhost:4173" },
  projects: [
    { name: "webkit", use: { ...devices["Desktop Safari"], viewport } },
    { name: "chromium", use: { ...devices["Desktop Chrome"], viewport } },
  ],
  webServer: { command: "bun run build && bun run preview", url: "http://localhost:4173", reuseExistingServer: false },
});
