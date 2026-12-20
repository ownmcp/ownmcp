import type { Page } from "@playwright/test";
import type { EngineState } from "../src/lib/shell.ts";
import { expect, running, settle, test } from "./fixture.ts";
import { matchPages } from "./shell.ts";

const since = Date.UTC(2026, 11, 3, 14, 10);
const later = Date.UTC(2026, 11, 3, 16, 45);
const state = (phase: string, episode = 1, at = since): EngineState => ({ phase, since: at, episode, version: "0.1.0" });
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

  for (const phase of ["starting", "restarting", "stopped", "paused", "stopping"]) {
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

matchPages();

const palette: Readonly<Record<"light" | "dark", Readonly<Record<string, readonly number[]>>>> = {
  light: { panel: [255, 255, 255], heading: [110, 109, 120], list: [255, 255, 255], edge: [228, 228, 231], label: [9, 9, 11], description: [110, 109, 120], switch: [24, 24, 27] },
  dark: { panel: [9, 9, 11], heading: [159, 159, 169], list: [9, 9, 11], edge: [34, 34, 35], label: [250, 250, 250], description: [159, 159, 169], switch: [228, 228, 231] },
};

for (const colorScheme of ["light", "dark"] as const) {
  test(`Settings takes the frame's ${colorScheme} colors`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await page.goto("/settings");
    await running(page, "running");
    await expect(page.getByRole("switch", { name: "Open at login" })).toBeChecked();
    await expect(page.getByText("OwnMCP 0.1.0", { exact: true })).toBeVisible();
    await settle(page);
    const drawn = await page.evaluate(() => {
      const canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
      const paint = (color: string, under: string) => {
        if (canvas === null) return [];
        canvas.fillStyle = under;
        canvas.fillRect(0, 0, 1, 1);
        canvas.fillStyle = color;
        canvas.fillRect(0, 0, 1, 1);
        return [...canvas.getImageData(0, 0, 1, 1).data.slice(0, 3)];
      };
      const style = (selector: string) => getComputedStyle(document.querySelector(selector) ?? document.body);
      const list = style("section > div");
      const under = list.backgroundColor;
      return {
        panel: paint(style('[data-slot="sidebar-inset"]').backgroundColor, "#000"),
        heading: paint(style("section h2").color, under),
        list: paint(under, "#000"),
        edge: paint(list.outlineColor, under),
        separator: paint(style("section > div > div:nth-child(2)").borderTopColor, under),
        label: paint(style('label[for="autostart"]').color, under),
        description: paint(style("section > div > div:nth-child(1) p").color, under),
        switch: paint(style("#autostart").backgroundColor, under),
      };
    });
    const wanted = palette[colorScheme];
    const found = new Map(Object.entries(drawn));
    const off = Object.entries({ ...wanted, separator: wanted["edge"] ?? [] }).flatMap(([part, color]) => {
      const seen = found.get(part) ?? [];
      return color.some((channel, index) => Math.abs(channel - (seen[index] ?? -99)) > 4) ? [`${part} ${seen.join(",")} for ${color.join(",")}`] : [];
    });
    expect(off).toEqual([]);
  });
}
