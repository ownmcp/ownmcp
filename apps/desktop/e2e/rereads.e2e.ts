import type { Page } from "@playwright/test";
import { expect, running, settle, test } from "./fixture.ts";

const heading = (page: Page) => page.getByRole("heading", { level: 2, name: "LinkedIn" });

const path = "/assistant/claude-desktop/linkedin";

test("a page starts no read when the focus follows a pause of the engine, wherever the device stalls between the two", async ({ page }) => {
  await page.goto(path);
  await running(page);
  await expect(heading(page)).toBeVisible();
  const stalls = await page.evaluate(async () => {
    const shell = window.ownmcpShell;
    const now = performance.now.bind(performance);
    const frame = () => new Promise((done) => requestAnimationFrame(done));
    const enter = (phase: string) => shell.phase({ phase, since: Date.now(), episode: 1, version: "0.1.0" });
    const reading: number[] = [];
    for (let stall = 0; stall < 40; stall += 1) {
      const refused = shell.refused();
      let checks = 0;
      performance.now = () => now() + (checks++ < stall ? 0 : 10);
      shell.answering = false;
      enter("paused");
      window.dispatchEvent(new Event("focus"));
      await frame();
      await frame();
      performance.now = now;
      if (shell.refused() > refused) reading.push(stall);
      const sent = shell.requests.length;
      shell.answering = true;
      enter("running");
      while (shell.requests.length < sent + 6) await frame();
    }
    return reading;
  });
  expect(stalls).toEqual([]);
});

test("a page reads once when the focus follows the start of the engine", async ({ page }) => {
  await page.goto(path);
  await expect.poll(() => page.evaluate(() => window.ownmcpShell.listeners())).toBeGreaterThan(3);
  await page.evaluate(() => {
    window.ownmcpShell.answering = true;
    window.ownmcpShell.phase({ phase: "running", since: Date.now(), episode: 1, version: "0.1.0" });
    window.dispatchEvent(new Event("focus"));
  });
  await expect(heading(page)).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.ownmcpShell.requests.length)).toBeGreaterThan(5);
  await settle(page);
  expect(await page.evaluate(() => [...window.ownmcpShell.requests].sort())).toEqual(["account list", "account list", "client access", "client list", "integration actions", "integration list"]);
});
