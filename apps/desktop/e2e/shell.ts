import type { Page } from "@playwright/test";
import references from "./frames.json" with { type: "json" };
import { expect, running, settle, test } from "./fixture.ts";

declare global {
  interface Window {
    readonly __OWNMCP_GATE__: {
      readonly frame: (name: string) => Promise<ReadonlyArray<string>>;
      readonly signedOut: (count: number) => void;
      readonly run: (name: string) => Promise<Readonly<Record<string, unknown>>>;
    };
  }
}

export const signOut = (page: Page, count: number) => page.evaluate((next) => window.__OWNMCP_GATE__.signedOut(next), count);

export const closing = (page: Page) => page.evaluate(() => window.__OWNMCP_GATE__.run("closing"));

export const matchFrames = (platform: "macos" | "other") => {
  for (const [name, state] of Object.entries(references.states).filter(([name]) => name.startsWith(`${platform} `))) {
    test(`${name} matches the frame "${state.frame}" within 1 px`, async ({ page }) => {
      await page.setViewportSize(state.viewport);
      await settle(page);
      expect(await page.evaluate((wanted) => window.__OWNMCP_GATE__.frame(wanted), name)).toEqual([]);
    });
  }
};

export const matchPages = () => {
  for (const [name, state] of Object.entries(references.states)) {
    if (!("route" in state)) continue;
    for (const colorScheme of ["light", "dark"] as const) {
      test(`${name} in ${colorScheme} matches the frame "${state.frame}" within 1 px`, async ({ page }) => {
        await page.emulateMedia({ colorScheme });
        await page.goto(state.route);
        await running(page, state.phase);
        await expect(page.getByText(/^OwnMCP \d/)).toBeVisible();
        await settle(page);
        expect(await page.evaluate((wanted) => window.__OWNMCP_GATE__.frame(wanted), name)).toEqual([]);
      });
    }
  }
};
