import type { Page } from "@playwright/test";
import type { EngineState } from "../src/lib/shell.ts";
import { expect, running, settle, test } from "./fixture.ts";

const since = Date.UTC(2026, 11, 3, 14, 10);
const later = Date.UTC(2026, 11, 3, 16, 45);
const state = (phase: string, episode = 1, at = since): EngineState => ({ phase, since: at, episode, version: "0.1.0" });
const failed = "OwnMCP could not restart the engine. Try again.";
const paused = "An update is installing. Restart returns when it finishes.";

const settings = async (page: Page, answering = false) => {
  await page.evaluate((on) => (window.ownmcpShell.answering = on), answering);
  await page.getByRole("link", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.ownmcpShell.listeners())).toBe(6);
  return {
    phase: (next: EngineState) => page.evaluate((delivered) => window.ownmcpShell.phase(delivered), next),
    restarts: () => page.evaluate(() => window.ownmcpShell.restarts()),
    answer: async (index: number, accepted: boolean) => {
      await page.evaluate(([at, outcome]) => window.ownmcpShell.answer(at, outcome), [index, accepted] as const);
      await settle(page);
    },
    stopTime: (stop = since) => page.evaluate((at) => new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(at), stop),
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

  test("a restart keeps the focus while it waits and after a refusal, and takes no second press", async ({ page }) => {
    const shell = await settings(page);
    await shell.phase(state("stopped", 3));
    await shell.restart.focus();
    await page.keyboard.press("Enter");
    await expect(shell.restart).toBeDisabled();
    await page.keyboard.press("Enter");
    await expect(shell.restart).toBeFocused();
    expect(await shell.restarts()).toEqual([3]);
    await shell.answer(0, false);
    await expect(shell.restart).toBeEnabled();
    await expect(shell.restart).toBeFocused();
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

  for (const phase of ["starting", "restarting", "stopped", "paused"]) {
    test(`the login switch turns disabled when a running engine goes ${phase}`, async ({ page }) => {
      const shell = await settings(page, true);
      await shell.phase(state("running"));
      await expect(shell.autostart).toBeEnabled();
      await shell.phase(state(phase));
      await expect(shell.autostart).toBeDisabled();
    });
  }

  test("a new stop that arrives before the accepted reply leaves the new row enabled", async ({ page }) => {
    const shell = await settings(page);
    await shell.phase(state("stopped", 1));
    await shell.restart.click();
    await expect(shell.restart).toBeDisabled();
    await shell.phase(state("starting", 1));
    await shell.phase(state("stopped", 2, later));
    await expect(page.getByText(`The engine stopped at ${await shell.stopTime(later)}`, { exact: true })).toBeVisible();
    await expect(shell.restart).toBeEnabled();
    expect(await shell.restarts()).toEqual([1]);
    await shell.answer(0, true);
    await expect(shell.restart).toBeEnabled();
    await expect(shell.failure).toHaveCount(0);
    await shell.restart.click();
    expect(await shell.restarts()).toEqual([1, 2]);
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

test.describe("the switch for updates", () => {
  test("covers the integrations alone on Linux, where a person installs each version of OwnMCP", async ({ page }) => {
    const shell = await settings(page, true);
    await shell.phase(state("running"));
    await expect(page.getByRole("switch", { name: "Update automatically" })).toBeEnabled();
    await expect(page.getByText("Integrations only. You install a new OwnMCP yourself.", { exact: true })).toBeVisible();
  });

  test.describe("on Windows", () => {
    test.use({ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko)" });

    test("covers OwnMCP and the integrations", async ({ page }) => {
      const shell = await settings(page, true);
      await shell.phase(state("running"));
      await expect(page.getByRole("switch", { name: "Update automatically" })).toBeEnabled();
      await expect(page.getByText("OwnMCP and integrations. OwnMCP restarts itself when idle.", { exact: true })).toBeVisible();
    });
  });
});
