import type { Page } from "@playwright/test";
import type { Level } from "@ownmcp/contracts/grant";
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

const calls = (page: Page) => page.evaluate(() => window.ownmcpShell.calls.map(({ tool, account, intentId }) => ({ tool, account, intentId })));

const lookFirst = 'This tool did not finish running. OwnMCP did not get an answer. Your change may have arrived on the site. Check there before selecting "Run" again, because a second run can send it twice.';

const unlisted = "OwnMCP cannot use this tool right now. It may not be allowed, or it is no longer installed. Check App access";

const requested = (page: Page) => page.evaluate(() => [...new Set(window.ownmcpShell.requests)]);

const run = (page: Page) => page.getByRole("button", { name: "Run" });

const chip = (page: Page, name: string) => page.locator("[data-slot=account-chip]").getByText(name, { exact: true }).locator("xpath=..");

test("Run shows the result with the desktop grant open, and at none names the tool and account and links to App access for that account", async ({ page }) => {
  await page.goto("/tool/linkedin/search_people?keywords=product+designer&limit=5");
  await grantDesktop(page, { "alex-morgan": "read" });
  await page.evaluate(() => {
    const access = window.ownmcpShell.access;
    window.ownmcpShell.access = { ...access, accounts: access.accounts.map((held) => (held.selector === "alex-morgan" ? { ...held, label: "Alex Morgan" } : held)) };
  });
  await running(page);
  await expect(page.getByRole("combobox", { name: "Account" })).toHaveText("Alex Morgan");
  await run(page).click();
  await expect(page.locator('[data-slot="tool-result"]')).toContainText("Dana Whitfield");
  await grantDesktop(page, { "alex-morgan": "none" });
  await run(page).click();
  const alert = page.getByRole("alert");
  await expect(alert).toHaveText("This app is not allowed to run search_people on Alex Morgan. Change in App access");
  await expect(page.locator('[data-slot="tool-result"]')).toHaveCount(0);
  expect(await page.evaluate(() => window.ownmcpShell.calls.map(({ tool, account, input }) => ({ tool, account, input })))).toEqual([
    { tool: "search_people", account: "alex-morgan", input: { keywords: "product designer", limit: 5 } },
    { tool: "search_people", account: "alex-morgan", input: { keywords: "product designer", limit: 5 } },
  ]);
  expect(await requested(page)).not.toContain("tool call");
  await alert.getByRole("link", { name: "Change in App access" }).click();
  await expect(page).toHaveURL((url) => url.pathname === "/settings/access/linkedin" && url.search === "?account=alex-morgan");
  await expect(page.getByRole("heading", { level: 2, name: "LinkedIn" })).toBeVisible();
  await expect(chip(page, "Alex Morgan")).toHaveAttribute("aria-checked", "true");
  await expect(chip(page, "alex-morgan-consulting")).toHaveAttribute("aria-checked", "false");
});

test("Run on a tool the desktop grant hides says that the app cannot use it and links to App access", async ({ page }) => {
  await page.goto("/tool/linkedin/send_message?conversation=c-1&text=hi");
  await grantDesktop(page, { "alex-morgan": "readWrite" }, ["send_message"]);
  await running(page);
  await run(page).click();
  await expect(page.getByRole("alert")).toHaveText(unlisted);
});

test("a retry of a submission keeps its intent id and account, and the next submission takes a new intent id", async ({ page }) => {
  await page.goto("/tool/linkedin/send_message?conversation=c-1&text=hi");
  await grantDesktop(page, { "alex-morgan": "readWrite" });
  await running(page);
  await expect(page.getByRole("combobox", { name: "Account" })).toHaveText("alex-morgan");
  await page.evaluate(() => {
    window.ownmcpShell.failing = { _tag: "OutcomeUnknown" };
  });
  await run(page).click();
  await expect(page.getByRole("alert")).toHaveText(lookFirst);
  await page.evaluate(() => {
    window.ownmcpShell.failing = null;
  });
  await run(page).click();
  await expect(page.locator('[data-slot="tool-result"]')).toContainText('"c-1-m2"');
  await run(page).click();
  await expect.poll(() => page.evaluate(() => window.ownmcpShell.calls.length)).toBe(3);
  await page.getByRole("combobox", { name: "Account" }).click();
  await page.getByRole("option", { name: "alex-morgan-consulting" }).click();
  await run(page).click();
  await expect(page.getByRole("alert")).toHaveText("This app is not allowed to run send_message on alex-morgan-consulting. Change in App access");
  await run(page).click();
  await expect.poll(() => page.evaluate(() => window.ownmcpShell.calls.length)).toBe(5);
  const [lost, retried, next, moved, again] = await calls(page);
  expect([lost?.account, retried?.account, next?.account, moved?.account, again?.account]).toEqual(["alex-morgan", "alex-morgan", "alex-morgan", "alex-morgan-consulting", "alex-morgan-consulting"]);
  expect(lost?.intentId).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
  expect(retried?.intentId).toBe(lost?.intentId);
  expect(next?.intentId).not.toBe(lost?.intentId);
  expect(moved?.intentId).not.toBe(next?.intentId);
  expect(again?.intentId).toBe(moved?.intentId);
});

const lose = (page: Page) =>
  page.evaluate(() => {
    window.ownmcpShell.failing = { _tag: "OutcomeUnknown" };
  });

const retry = async (page: Page) => {
  await page.evaluate(() => {
    window.ownmcpShell.failing = null;
  });
  await run(page).click();
  await expect.poll(() => page.evaluate(() => window.ownmcpShell.calls.length)).toBe(2);
  const [lost, retried] = await calls(page);
  return { lost, retried };
};

test("a retry after a reread drops the account of the submission sends that account and intent id again", async ({ page }) => {
  await page.goto("/tool/linkedin/send_message?conversation=c-1&text=hi");
  await grantDesktop(page, { "alex-morgan": "readWrite", "alex-morgan-consulting": "readWrite" });
  await running(page);
  const account = page.getByRole("combobox", { name: "Account" });
  await expect(account).toHaveText("alex-morgan");
  await lose(page);
  await run(page).click();
  await expect(page.getByRole("alert")).toHaveText(lookFirst);
  await page.evaluate(() => {
    const access = window.ownmcpShell.access;
    window.ownmcpShell.access = { ...access, accounts: access.accounts.filter(({ selector }) => selector !== "alex-morgan") };
    window.dispatchEvent(new Event("focus"));
  });
  await account.click();
  await expect(page.getByRole("option")).toHaveText(["alex-morgan-consulting", "alex-morgan"]);
  await page.keyboard.press("Escape");
  await expect(account).toHaveText("alex-morgan");
  const { lost, retried } = await retry(page);
  expect(retried).toEqual({ tool: "send_message", account: "alex-morgan", intentId: lost?.intentId });
});

test("a retry after the user leaves and reopens the tool view sends the account and intent id of the open submission", async ({ page }) => {
  await page.goto("/tool/linkedin/send_message?conversation=c-1&text=hi");
  await grantDesktop(page, { "alex-morgan": "readWrite", "alex-morgan-consulting": "readWrite" });
  await running(page);
  const account = page.getByRole("combobox", { name: "Account" });
  await account.click();
  await page.getByRole("option", { name: "alex-morgan-consulting" }).click();
  await lose(page);
  await run(page).click();
  await expect(page.getByRole("alert")).toHaveText(lookFirst);
  await page.getByRole("link", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Settings");
  await page.goBack();
  await expect(account).toHaveText("alex-morgan-consulting");
  const { lost, retried } = await retry(page);
  expect(retried).toEqual({ tool: "send_message", account: "alex-morgan-consulting", intentId: lost?.intentId });
});

const sent = (page: Page) => page.evaluate(() => window.ownmcpShell.calls.map(({ tool, account, input, intentId }) => ({ tool, account, input, intentId })));

const reopen = async (page: Page) => {
  await page.getByRole("link", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Settings");
  await page.goBack();
  await expect(run(page)).toBeEnabled();
};

test("a retry while the grant hides the tool and after it lists the tool again sends the first press's account, intent id and input", async ({ page }) => {
  await page.goto("/tool/linkedin/send_message?text=hi&conversation=c-1");
  await grantDesktop(page, { "alex-morgan": "readWrite" });
  await running(page);
  await expect(page.getByRole("combobox", { name: "Account" })).toHaveText("alex-morgan");
  await lose(page);
  await run(page).click();
  await expect(page.getByRole("alert")).toHaveText(lookFirst);
  await page.evaluate(() => {
    window.ownmcpShell.failing = null;
  });
  await grantDesktop(page, { "alex-morgan": "readWrite" }, ["send_message"]);
  await reopen(page);
  await run(page).click();
  await expect(page.getByRole("alert")).toHaveText(unlisted);
  await grantDesktop(page, { "alex-morgan": "readWrite" });
  await reopen(page);
  await run(page).click();
  await expect(page.locator('[data-slot="tool-result"]')).toBeVisible();
  const [first, ...again] = await sent(page);
  expect(first?.intentId).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
  expect(again).toEqual([first, first]);
});

test("a write first pressed while the grant hides the tool takes an intent id once the tool is listed again", async ({ page }) => {
  await page.goto("/tool/linkedin/send_message?text=hi&conversation=c-1");
  await grantDesktop(page, { "alex-morgan": "readWrite" }, ["send_message"]);
  await running(page);
  await expect(run(page)).toBeEnabled();
  await run(page).click();
  await expect(page.getByRole("alert")).toHaveText(unlisted);
  await grantDesktop(page, { "alex-morgan": "readWrite" });
  await reopen(page);
  await run(page).click();
  await expect(page.locator('[data-slot="tool-result"]')).toBeVisible();
  const [hidden, listed] = await sent(page);
  expect(hidden?.intentId).toBeUndefined();
  expect(listed?.intentId).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
});

test("a write with an unknown outcome keeps its intent id while another write of the same tool completes", async ({ page }) => {
  await page.goto("/tool/linkedin/send_message?conversation=c-1&text=hi");
  await grantDesktop(page, { "alex-morgan": "readWrite" });
  await running(page);
  const text = page.getByRole("textbox", { name: "text", exact: true });
  await lose(page);
  await run(page).click();
  await expect(page.getByRole("alert")).toHaveText(lookFirst);
  await page.evaluate(() => {
    window.ownmcpShell.failing = null;
  });
  await text.fill("bye");
  await run(page).click();
  await expect(page.locator('[data-slot="tool-result"]')).toBeVisible();
  await text.fill("hi");
  await run(page).click();
  await expect.poll(() => page.evaluate(() => window.ownmcpShell.calls.length)).toBe(3);
  const [lost, other, retried] = await sent(page);
  expect(other?.input).toEqual({ conversation: "c-1", text: "bye" });
  expect(other?.intentId).not.toBe(lost?.intentId);
  expect(retried).toEqual(lost);
});
