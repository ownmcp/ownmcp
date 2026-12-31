import type { Locator, Page } from "@playwright/test";
import { expect, settle, test } from "./fixture.ts";
import { workplace } from "./workplace.ts";

test.use({ given: workplace });

type Case = { readonly path: string; readonly phase?: string; readonly shown?: (page: Page) => readonly Locator[] };

const cases: readonly Case[] = [
  { path: "/inbox" },
  { path: "/activity", phase: "running", shown: (page) => [page.getByText("Nothing yet", { exact: true })] },
  { path: "/accounts", phase: "running", shown: (page) => [page.getByText("alex-morgan-consulting", { exact: true })] },
  { path: "/accounts/alex-morgan", phase: "running", shown: (page) => [page.getByRole("switch"), page.getByRole("button", { name: "Copy identifier" })] },
  { path: "/assistants", phase: "running", shown: (page) => [page.getByRole("link", { name: /Claude/ })] },
  { path: "/assistant/claude-desktop", phase: "running", shown: (page) => [page.getByRole("switch", { name: "Change OwnMCP settings" })] },
  { path: "/settings", phase: "stopped", shown: (page) => [page.getByText("OwnMCP 0.1.0", { exact: true }), page.getByRole("button", { name: "Restart engine" })] },
  { path: "/integration/linkedin" },
  { path: "/tool/linkedin/search_people" },
];

const spill = (page: Page) =>
  page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const named = (element: Element) => `${element.tagName.toLowerCase()} "${(element.textContent ?? "").trim().slice(0, 30)}"`;
    const visible = [...document.querySelectorAll("body *")].filter((element) => element.checkVisibility({ visibilityProperty: true, checkVisibilityCSS: true }) && getComputedStyle(element).clip !== "rect(0px, 0px, 0px, 0px)");
    const outside = visible.flatMap((element) => {
      const box = element.getBoundingClientRect();
      return box.width === 0 || box.height === 0 || (box.left >= -0.5 && box.right <= width + 0.5) ? [] : [`${named(element)} ${Math.round(box.left)}..${Math.round(box.right)}`];
    });
    const ranges = visible.flatMap((element) =>
      ["auto", "scroll"].includes(getComputedStyle(element).overflowX) && element.scrollWidth > element.clientWidth ? [`${named(element)} ${element.clientWidth} of ${element.scrollWidth}`] : [],
    );
    return { scroll: document.documentElement.scrollWidth - width, outside, ranges };
  });

for (const { path, phase, shown } of cases) {
  for (const open of [false, true]) {
    test(`at 600 px ${path} with the sidebar ${open ? "open" : "closed"} has no sideways scroll range and no element outside the window`, async ({ page }) => {
      await page.setViewportSize({ width: 600, height: 720 });
      await page.goto(path);
      await settle(page);
      if (phase !== undefined) {
        await expect.poll(() => page.evaluate(() => window.ownmcpShell.listeners())).toBeGreaterThan(0);
        await page.evaluate((next) => {
          window.ownmcpShell.answering = true;
          window.ownmcpShell.phase({ phase: next, since: Date.UTC(2026, 11, 3, 14, 10), episode: 1, version: "0.1.0" });
        }, phase);
      }
      for (const element of shown?.(page) ?? []) await expect(element).toBeVisible();
      if (open) await page.getByRole("button", { name: "Sidebar" }).click();
      await settle(page);
      await expect(page.getByRole("button", { name: "Sidebar" })).toHaveAttribute("aria-expanded", String(open));
      expect(await spill(page)).toEqual({ scroll: 0, outside: [], ranges: [] });
    });
  }
}
