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

const unlisted = "OwnMCP cannot use this tool right now. It may not be allowed, or it is no longer installed. Check App access";

for (const part of Array.from({ length: 24 }, (_, index) => index))
  test(`the account list fills after the first way back ${part}`, async ({ page }) => {
    test.setTimeout(1_300_000);
    const selector = page.getByRole("combobox", { name: "Account" });
    const run = page.getByRole("button", { name: "Run" });
    const choose = async (round: number) => {
      await expect(selector, `round ${round}`).toHaveText("Choose an account");
      await selector.click();
      await page.getByRole("option", { name: "alex-morgan", exact: true }).click();
    };
    for (const round of Array.from({ length: Number(process.env.ROUNDS ?? process.env.TURNS ?? 90) }, (_, index) => index)) {
      await page.goto(`/tool/linkedin/send_message?text=hi&conversation=c-${round}`);
      await grantDesktop(page, { "alex-morgan": "readWrite" }, ["send_message"]);
      await running(page);
      await choose(round);
      await expect(run).toBeEnabled();
      await run.click();
      await expect(page.getByRole("alert")).toHaveText(unlisted);
      await grantDesktop(page, { "alex-morgan": "readWrite" });
      await page.getByRole("link", { name: "Settings" }).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Settings");
      await page.goBack();
      await choose(round);
    }
    if (process.env.ROUNDS !== undefined) {
      await page.evaluate(() => {
        window.ownmcpShell.holding = ["account list"];
      });
      await page.getByRole("link", { name: "Settings" }).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Settings");
      await page.goBack();
      await page.waitForTimeout(1500);
      expect("held").toBe("free");
    }
  });
