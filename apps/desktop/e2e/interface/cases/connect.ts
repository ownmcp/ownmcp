import type { Page } from "@playwright/test";
import { expect, refusedAs, test } from "../fixture.ts";

test.use({ chrome: true });

test.skip(process.platform === "darwin", "Chrome opens no page on macOS while HOME is the folder of the test.");

test.skip(process.platform === "win32" && process.env["CI"] === undefined, "The run opens windows of Chrome on the screen of the developer.");

test.setTimeout(240_000);

const view = (page: Page) => {
  const dialog = page.getByRole("dialog");
  const row = page.locator("[data-location]").getByRole("listitem");
  return {
    dialog,
    row,
    badge: row.locator("[data-slot=badge]"),
    step: row.locator("[data-part=step]").getByRole("button"),
    press: (name: string) => dialog.locator("[data-slot=dialog-footer]").getByRole("button", { name, exact: true }).click(),
    opens: () => expect(dialog).toHaveAccessibleName("Finish signing in to Fixture site", { timeout: 60_000 }),
  };
};

test("a person adds an account in the window of Chrome, cancels, signs in as another person, and signs in again after a sign-out", async ({ page, engine, assistant }) => {
  const { dialog, row, badge, step, press, opens } = view(page);
  const add = page.getByRole("button", { name: "Add account", exact: true });
  await page.goto("/accounts");

  await add.click();
  await press("Connect");
  await opens();
  await press("Cancel");
  await expect(dialog).toHaveCount(0);
  await expect(add).toBeVisible();
  await expect(row).toHaveCount(0);
  await expect.poll(async () => await engine.ask("account list", {})).toEqual({ accounts: [] });

  await add.click();
  await press("Connect");
  await opens();
  await engine.signsIn("nobody");
  await expect(dialog).toHaveAccessibleDescription("The browser window closed before you were signed in.", { timeout: 60_000 });
  await press("Try again");
  await opens();
  await page.keyboard.press("Escape");
  await expect(badge).toHaveText("Signing in");
  await page.reload();
  await expect(badge).toHaveText("Signing in");
  await step.click();
  await opens();
  await page.keyboard.press("Escape");
  await engine.signsIn("a");
  await expect(badge).toHaveText("Connected", { timeout: 60_000 });
  await expect(add).toHaveCount(0);
  const { accounts } = await engine.ask("account list", {});
  const account = accounts[0]?.selector ?? "";
  expect(await assistant.call("whoami", { account })).toMatchObject({ structuredContent: { id: "a" } });

  await engine.signsOut();
  expect(await assistant.call("whoami", { account })).toMatchObject(refusedAs("SignedOut"));
  await engine.aMinuteLater();
  expect(await assistant.call("whoami", { account })).toMatchObject(refusedAs("SignedOut"));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(badge).toHaveText("Signed out");

  const needs = page.locator("[data-part=needs]").getByRole("listitem");
  const activity = page.getByRole("link", { name: "Activity", exact: true });
  const list = page.getByRole("navigation", { name: "Sections" }).getByRole("link", { name: "Accounts", exact: true });
  await activity.click();
  await expect(needs).toHaveText(["You are signed out of Fixture siteOpen account"]);
  await needs.getByRole("link").click();
  await expect(page).toHaveURL(new RegExp(`/accounts/${account}$`, "u"));
  await expect(page.locator("[data-sign-in]")).toContainText("You are signed out of Fixture site");
  await expect(dialog).toHaveCount(0);
  await expect(list).toHaveAccessibleDescription("1 account needs a sign-in");
  await activity.click();
  const link = /ownmcp:[^"\\]+/u.exec(JSON.stringify(await assistant.call("whoami", { account })))?.[0] ?? "";
  await page.evaluate((opened) => window.openLink(opened), link);
  await expect(page).toHaveURL(new RegExp(`/accounts/${account}$`, "u"));
  await expect(page.locator("[data-sign-in]")).toContainText("You are signed out of Fixture site");
  await expect(dialog).toHaveCount(0);
  await list.click();

  await expect(step).toHaveText("Sign in again");
  await step.click();
  await press("Sign in");
  await opens();
  await engine.signsIn("b");
  await expect(dialog).toContainText("That was a different Fixture site account, so OwnMCP did not keep the sign-in.", { timeout: 60_000 });
  await press("Close");
  await expect(badge).toHaveText("Signed out");
  await step.click();
  await press("Sign in");
  await opens();
  await engine.signsIn("a");
  await expect(dialog).toHaveCount(0, { timeout: 60_000 });
  await expect(badge).toHaveText("Connected");
  await expect(row.getByRole("link")).toBeFocused();
  expect(await assistant.call("whoami", { account })).toMatchObject({ structuredContent: { id: "a" } });
  await activity.click();
  await expect(page.locator("[data-entry]").first()).toBeVisible();
  await expect(needs).toHaveCount(0);
  await expect(list).toHaveAccessibleDescription("");
});

test("a person keeps the window open while the site wants a pause, closes it after that and is connected", async ({ page, engine }) => {
  const { dialog, badge, press, opens } = view(page);
  const add = page.getByRole("button", { name: "Add account", exact: true });
  await page.goto("/accounts");

  await add.click();
  await press("Connect");
  await opens();
  await engine.siteAsksToWait(20);
  await expect(dialog).toHaveAccessibleName("Keep the browser window open");
  await expect(dialog).toHaveAccessibleDescription(/^Fixture site asked OwnMCP to slow down until \d{2}:\d{2}(?: on \d+ \w+)?\. Leave the browser window open until then\./);
  await expect(dialog).toHaveAccessibleDescription("You can close the browser window now if you are signed in to Fixture site there. OwnMCP then checks your sign-in.", { timeout: 40_000 });
  await engine.signsIn("a");
  await expect(badge).toHaveText("Connected", { timeout: 60_000 });
  await expect(dialog).toHaveCount(0);
});

test("a person who closes the window during a pause of the site gets the time of the next try", async ({ page, engine }) => {
  const { dialog, press, opens } = view(page);
  await page.goto("/accounts");
  await page.getByRole("button", { name: "Add account", exact: true }).click();
  await press("Connect");
  await opens();
  await engine.siteAsksToWait(600);
  await expect(dialog).toHaveAccessibleName("Keep the browser window open");
  await engine.signsIn("a");
  await expect(dialog).toHaveAccessibleDescription(/^Fixture site asked OwnMCP to slow down\. You can sign in again at \d{2}:\d{2}(?: on \d+ \w+)?\.$/, { timeout: 60_000 });
  expect(await engine.ask("account list", {})).toEqual({ accounts: [] });
});

test("a second start of an assistant after the person closed the window opens no window, and Activity says that it did not finish", async ({ page, engine, assistant }) => {
  const [site] = (await engine.ask("integration list", {})).integrations;
  if (site === undefined) throw new Error("The engine has no site.");
  const asks = async (input: Parameters<typeof assistant.call>[1]): Promise<unknown> => (await assistant.call("ownmcp_account_connect", input))["structuredContent"];
  const start = { integration: site.integration };
  const started = await asks(start);
  expect(started).toMatchObject({ state: "opening", attempt: expect.any(String) });
  const attempt = String(Reflect.get(Object(started), "attempt"));
  await expect.poll(() => asks({ form: "follow", attempt }), { timeout: 60_000 }).toMatchObject({ state: "waiting" });
  await engine.signsIn("nobody");
  const closed = { state: "cancelled", attempt, by: "window" };
  await expect.poll(() => asks({ form: "follow", attempt }), { timeout: 60_000 }).toEqual(closed);
  expect(await asks(start)).toEqual(closed);

  await page.goto("/activity");
  await expect(page.locator("[data-entry]")).toHaveText([/Tried to start a sign-in to Fixture siteDid not finish$/u, /Started a sign-in to Fixture site$/u]);
  await expect(page.locator("[data-part=group] h2")).toHaveCount(1);
  await expect(page.locator("[data-part=group] h2")).not.toContainText("You");
});
