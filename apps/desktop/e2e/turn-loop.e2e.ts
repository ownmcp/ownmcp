import type { Page } from "@playwright/test";
import type { Level } from "@ownmcp.dev/contracts/grant";
import { expect, running, test } from "./fixture.ts";

const grantDesktop = (page: Page, levels: Readonly<Record<string, Level>>, exceptions: readonly string[] = []) =>
  page.evaluate(
    ({ levels, exceptions }) => {
      window.ownmcpShell.access = {
        ...window.ownmcpShell.access,
        desktop: {
          grant: {
            principal: { entry: "desktop" },
            selection: { kind: "namedAccounts" },
            newTools: "level",
            known: [],
            entries: Object.entries(levels).map(([account, level]) => ({ kind: "account" as const, account, integration: "linkedin", level, exceptions: [...exceptions] })),
          },
          revision: `d${Date.now()}`,
        },
      };
    },
    { levels, exceptions },
  );

const rounds = (page: Page, delays: readonly number[]) =>
  page.evaluate(async (delays) => {
    const pause = (ms: number) => new Promise((resolve) => (ms < 0 ? queueMicrotask(() => resolve(null)) : setTimeout(resolve, ms)));
    const account = () => document.querySelector('[role="combobox"]')?.textContent?.trim() ?? null;
    const until = async (found: () => boolean, within: number) => {
      const end = performance.now() + within;
      while (!found()) {
        if (performance.now() > end) return false;
        await pause(1);
      }
      return true;
    };
    for (const [round, delay] of delays.entries()) {
      document.querySelector<HTMLAnchorElement>('a[href$="/settings"]')?.click();
      await until(() => document.querySelector("h1")?.textContent === "Settings", 4000);
      await pause(delay);
      history.back();
      await until(() => document.querySelector('[role="combobox"]') !== null, 4000);
      if (!(await until(() => (account() ?? "") !== "", 5000))) return { round, delay, account: account(), path: location.pathname };
      await pause(delays[(round * 7) % delays.length] ?? 0);
    }
    return null;
  }, delays);

for (const part of Array.from({ length: 12 }, (_, index) => index))
  test(`the account list fills after every way back ${part}`, async ({ page }) => {
    test.setTimeout(600_000);
    await page.goto("/tool/linkedin/send_message?text=hi&conversation=c-1");
    await grantDesktop(page, { "alex-morgan": "readWrite" });
    await running(page);
    await expect(page.getByRole("combobox", { name: "Account" })).toHaveText("Choose an account");
    expect(await rounds(page, Array.from({ length: 400 }, () => Math.floor(Math.random() * 30) - 3))).toBeNull();
  });
