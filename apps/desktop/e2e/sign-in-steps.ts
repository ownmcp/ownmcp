import type { Page } from "@playwright/test";
import { enroll } from "./accounts.ts";
import { expect, running } from "./fixture.ts";
import type { MockedShell } from "./ipc.ts";

export const move = (page: Page, state: Parameters<MockedShell["moveSignIn"]>[0]) => page.evaluate((state) => window.ownmcpShell.moveSignIn(state), state);

export const calls = (page: Page) => page.evaluate(() => window.ownmcpShell.signIns);

export const begun = (page: Page, times = 1) => expect.poll(async () => (await calls(page)).starts.length).toBe(times);

export const view = (page: Page) => {
  const dialog = page.getByRole("dialog");
  return {
    dialog,
    press: (name: string) => dialog.locator("[data-slot=dialog-footer]").getByRole("button", { name, exact: true }),
    code: dialog.getByRole("img", { name: "QR code" }),
    add: page.locator("header").getByRole("button", { name: "Add integration", exact: true }),
    first: page.locator("[data-location]").getByRole("button", { name: "Add integration", exact: true }),
    row: (label: string) => page.locator("[data-location]").getByRole("listitem").filter({ has: page.getByText(label, { exact: true }) }),
  };
};

export const open = async (page: Page, integrations: MockedShell["access"]["integrations"], accounts: MockedShell["access"]["accounts"] = []) => {
  await page.goto("/accounts");
  await enroll(page, accounts, integrations);
  await running(page);
  await expect(page.getByText("Starting OwnMCP", { exact: true })).toHaveCount(0);
  return view(page);
};
