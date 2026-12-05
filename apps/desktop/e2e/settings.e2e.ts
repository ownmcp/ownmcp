import type { Page } from "@playwright/test";
import type { EngineState } from "../src/lib/shell.ts";
import { expect, settle, test } from "./fixture.ts";

const since = Date.UTC(2026, 11, 3, 14, 10);
const state = (phase: string, episode = 1): EngineState => ({ phase, since, episode, version: "0.1.0" });
const failed = "OwnMCP could not restart the engine. Try again.";
const paused = "An update is installing. Restart returns when it finishes.";

const settings = async (page: Page, answering = false) => {
  const before = await page.evaluate((on) => {
    window.ownmcpShell.answering = on;
    return window.ownmcpShell.listeners();
  }, answering);
  await page.getByRole("link", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.ownmcpShell.listeners())).toBe(before + 2);
  return {
    phase: (next: EngineState) => page.evaluate((delivered) => window.ownmcpShell.phase(delivered), next),
    restarts: () => page.evaluate(() => window.ownmcpShell.restarts()),
    answer: async (index: number, accepted: boolean) => {
      await page.evaluate(([at, outcome]) => window.ownmcpShell.answer(at, outcome), [index, accepted] as const);
      await settle(page);
    },
    stopTime: () => page.evaluate((at) => new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(at), since),
    restart: page.getByRole("button", { name: "Restart engine" }),
    versions: page.getByText("OwnMCP 0.1.0", { exact: true }),
    autostart: page.getByRole("switch", { name: "Open at login" }),
    failure: page.getByText(failed),
  };
};

test.describe("T15 the stopped-engine row", () => {
  test("a stopped engine shows one version row with its stop time and an enabled restart", async ({ page }) => {
    const shell = await settings(page);
    await shell.phase(state("stopped"));
    await expect(shell.versions).toHaveCount(1);
    await expect(page.getByText(`The engine stopped at ${await shell.stopTime()}`, { exact: true })).toBeVisible();
    await expect(shell.restart).toBeEnabled();
  });

  test("a click asks the shell to restart once for the stop it shows", async ({ page }) => {
    const shell = await settings(page);
    await shell.phase(state("stopped", 3));
    await shell.restart.click();
    await expect(shell.restart).toBeDisabled();
    await shell.restart.click({ force: true });
    expect(await shell.restarts()).toEqual([3]);
  });

  test("a refusal clears the wait and shows the failure line", async ({ page }) => {
    const shell = await settings(page);
    await shell.phase(state("stopped"));
    await shell.restart.click();
    await shell.answer(0, false);
    await expect(shell.failure).toBeVisible();
    await expect(shell.restart).toBeEnabled();
  });

  test("a pause disables the restart and says why", async ({ page }) => {
    const shell = await settings(page);
    await shell.phase(state("paused"));
    await expect(shell.versions).toHaveCount(1);
    await expect(page.getByText(paused, { exact: true })).toBeVisible();
    await expect(shell.restart).toBeDisabled();
  });

  test("a running engine shows the plain version row and no restart", async ({ page }) => {
    const shell = await settings(page, true);
    await shell.phase(state("running"));
    await expect(shell.versions).toHaveCount(1);
    await expect(shell.restart).toHaveCount(0);
    await expect(shell.autostart).toBeEnabled();
  });

  test("the login switch is disabled while the engine is not running", async ({ page }) => {
    const shell = await settings(page, true);
    await shell.phase(state("running"));
    await expect(shell.autostart).toBeEnabled();
    for (const phase of ["stopped", "paused", "starting"]) {
      await shell.phase(state(phase));
      await expect(shell.autostart).toBeDisabled();
    }
  });

  test("a new stop that arrives before the accepted reply leaves the new row enabled", async ({ page }) => {
    const shell = await settings(page);
    await shell.phase(state("stopped", 1));
    await shell.restart.click();
    await shell.phase(state("starting", 1));
    await shell.phase(state("stopped", 2));
    await shell.answer(0, true);
    await expect(shell.restart).toBeEnabled();
    await expect(shell.failure).toHaveCount(0);
  });

  test("a reply for an earlier stop changes nothing after the row comes back", async ({ page }) => {
    const shell = await settings(page);
    await shell.phase(state("stopped", 1));
    await shell.restart.click();
    await shell.phase(state("stopped", 2));
    await shell.restart.click();
    expect(await shell.restarts()).toEqual([1, 2]);
    await shell.answer(0, false);
    await expect(shell.restart).toBeDisabled();
    await expect(shell.failure).toHaveCount(0);
    await shell.answer(1, false);
    await expect(shell.restart).toBeEnabled();
    await expect(shell.failure).toBeVisible();
  });
});
