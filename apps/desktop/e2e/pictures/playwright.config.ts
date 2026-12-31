import { defineConfig, devices } from "@playwright/test";

const look = { deviceScaleFactor: 2, locale: "en-US", timezoneId: "Europe/Berlin", baseURL: `http://localhost:${process.env["PREVIEW_PORT"]}` };

export default defineConfig({
  testMatch: "pictures.ts",
  outputDir: "../../target/playwright-pictures",
  fullyParallel: true,
  workers: 4,
  reporter: "list",
  projects: [
    { name: "chrome", use: { ...devices["Desktop Chrome"], ...look, launchOptions: { args: ["--font-render-hinting=none"] } } },
    { name: "webkit", use: { ...devices["Desktop Safari"], ...look } },
  ],
  webServer: { command: "bun run build --outDir target/pictures-app && bun run preview --outDir target/pictures-app", cwd: "../..", wait: { stdout: /localhost:(?<preview_port>\d+)\// } },
});
