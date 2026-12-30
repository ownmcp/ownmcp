import { defineConfig, devices } from "@playwright/test";

const viewport = { width: 1120, height: 720 };
const agents = {
  macos: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
  other: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko)",
};
const macos = "*.macos.e2e.ts";
const release = "*.release.e2e.ts";
const elsewhere = [macos, release];

export default defineConfig({
  testDir: "e2e",
  testMatch: "*.e2e.ts",
  outputDir: "target/playwright",
  fullyParallel: true,
  forbidOnly: process.env["CI"] !== undefined,
  reporter: "list",
  use: { baseURL: `http://localhost:${process.env["PREVIEW_PORT"]}`, trace: { mode: "retain-on-failure", screenshots: false } },
  projects: [
    { name: "webkit", testIgnore: elsewhere, use: { ...devices["Desktop Safari"], viewport, userAgent: agents.other } },
    { name: "chromium", testIgnore: elsewhere, use: { ...devices["Desktop Chrome"], viewport, userAgent: agents.other } },
    { name: "webkit-macos", testMatch: macos, use: { ...devices["Desktop Safari"], viewport, userAgent: agents.macos } },
    { name: "chromium-macos", testMatch: macos, use: { ...devices["Desktop Chrome"], viewport, userAgent: agents.macos } },
    { name: "webkit-release", testMatch: release, use: { ...devices["Desktop Safari"], viewport, userAgent: agents.other, baseURL: `http://localhost:${process.env["RELEASE_PORT"]}` } },
  ],
  webServer: [
    { command: "bun run build:gate && bun run preview:gate", wait: { stdout: /localhost:(?<preview_port>\d+)\// } },
    { command: "bun run build --outDir target/e2e-release && bun run preview --outDir target/e2e-release", wait: { stdout: /localhost:(?<release_port>\d+)\// } },
  ],
});
