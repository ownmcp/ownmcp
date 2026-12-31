import type { Page } from "@playwright/test";
import { enter } from "./accounts.ts";
import { expect, running, settle, test } from "./fixture.ts";
import { workplace } from "./workplace.ts";

test.use({ given: workplace });

const heading = (page: Page) => page.getByRole("heading", { level: 2, name: "LinkedIn" });

const path = "/assistant/claude-desktop/linkedin";

test("a page starts no read when the focus follows a pause of the engine, wherever the device stalls between the two", async ({ page }) => {
  await page.goto(path);
  await running(page);
  await expect(heading(page)).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.ownmcpShell.requests.length)).toBeGreaterThan(6);
  await settle(page);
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
      while (shell.requests.length < sent + 8) await frame();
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
  await expect.poll(() => page.evaluate(() => window.ownmcpShell.requests.length)).toBeGreaterThan(7);
  await settle(page);
  expect(await page.evaluate(() => [...window.ownmcpShell.requests].sort())).toEqual(["account list", "account list", "client access", "client list", "client list", "integration actions", "integration list", "status show"]);
});

test("a page shows no old failure when the engine starts and runs in the same moment", async ({ page }) => {
  await page.goto(path);
  await enter(page, "stopped");
  await expect(page.getByRole("alert")).toBeVisible();
  await page.evaluate(() => {
    const shell = window.ownmcpShell;
    shell.holding = ["client list", "client access"];
    shell.answering = true;
    for (const phase of ["starting", "running"]) shell.phase({ phase, since: Date.now(), episode: 1, version: "0.1.0" });
  });
  await expect.poll(() => page.evaluate(() => window.ownmcpShell.held())).toBeGreaterThan(0);
  await settle(page);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await page.evaluate(() => window.ownmcpShell.release());
  await expect(heading(page)).toBeVisible();
});

test("Storage leads to Settings when the engine stops before the first read, whichever part of the page hears it first", async ({ page }) => {
  await page.addInitScript(() => {
    const { __TAURI_INTERNALS__: internals } = window as unknown as { readonly __TAURI_INTERNALS__: { invoke: (command: string, payload?: { readonly listener?: unknown }, options?: unknown) => Promise<unknown> } };
    const { invoke } = internals;
    const listeners: unknown[] = [];
    Object.assign(window, { listeners });
    internals.invoke = (command, payload, options) => {
      if (command === "phases") listeners.push(payload?.listener);
      return invoke(command, payload, options);
    };
  });
  const waiting = page.getByText("Starting OwnMCP", { exact: true });
  const tell = (phase: string, first: number) =>
    page.evaluate(
      async ({ phase, first }) => {
        const { listeners } = window as unknown as { readonly listeners: ReadonlyArray<{ readonly onmessage: (state: unknown) => void }> };
        const send = (told: typeof listeners) => told.forEach((listener) => listener.onmessage({ phase, since: Date.now(), episode: 1, version: "0.1.0" }));
        const frame = () => new Promise((done) => requestAnimationFrame(done));
        send(listeners.slice(first, first + 1));
        await frame();
        await frame();
        send(listeners.filter((_, index) => index !== first));
      },
      { phase, first },
    );
  await page.goto("/settings/storage");
  await expect.poll(() => page.evaluate(() => window.ownmcpShell.listeners())).toBeGreaterThan(3);
  await expect(waiting).toBeVisible();
  for (let first = 0; first < (await page.evaluate(() => window.ownmcpShell.listeners())); first += 1) {
    await tell("stopped", first);
    await expect(waiting).toHaveCount(0);
    await expect(page.getByRole("alert").getByRole("link", { name: "Settings", exact: true })).toBeVisible();
    await tell("starting", first);
    await expect(waiting).toBeVisible();
  }
});
