import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "@playwright/test";
import { type Engine, expect, refusedAs, sizeText, test } from "../fixture.ts";

test.use({ accounts: { Ada: "active", Ben: "active" } });

const badge = (page: Page) => page.locator("[data-location]").locator("[data-slot=badge]");

const ask = async (page: Page) => {
  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: "Delete data on this device", exact: true }).click();
  return page.getByRole("dialog", { name: "Remove this account and delete its data?" });
};

test("a person deletes the data of an account, and a second connection finds only the other account", async ({ page, engine, assistant }) => {
  const [ada, ben] = [await engine.selectorOf("Ada"), await engine.selectorOf("Ben")];
  for (const account of [ada, ben]) await assistant.call("get_conversation", { account, id: "c-1" });
  const size = sizeText(await engine.sizeOf("Ben"));

  await page.goto(`/accounts/${ben}`);
  const dialog = await ask(page);
  await expect(dialog).toContainText(`Saved messages and profiles, and the sign-in: ${size} on this device. This cannot be undone.`);
  await dialog.getByRole("button", { name: "Remove and delete data" }).click();
  await expect(page.getByRole("group", { name: "Account deleted from this device. Ben on Fixture site", exact: true })).toBeVisible();

  const { accounts } = await engine.ask("account list", {});
  expect(accounts.map(({ label, state }) => [label, state])).toEqual([["Ada", "active"]]);
  expect((await engine.ask("storage show", {})).accounts.map(({ selector }) => selector)).toEqual([ada]);
  expect(await assistant.call("get_conversation", { account: ben, id: "c-1" })).toMatchObject(refusedAs("GrantDenied"));

  await expect(page.locator("[data-location]").getByRole("listitem").getByRole("link")).toHaveText(["Fixture siteAdaThis deviceConnected"]);
});

test("a person who quits before the removal ends finds the account disconnected with its data, and can delete it", async ({ page, engine, assistant }) => {
  const ben = await engine.selectorOf("Ben");
  await page.goto(`/accounts/${ben}`);
  await expect(badge(page)).toHaveText("Connected");
  const size = await engine.sizeOf("Ben");
  const write = await engine.hold("write");
  const sent = assistant.call("send_message", { account: ben, conversation: "c-1", text: "hello" });
  await write.reached();
  await (await ask(page)).getByRole("button", { name: "Remove and delete data" }).click();
  await expect(badge(page)).toHaveText("Removing");
  await expect.poll(async () => (await engine.ask("account list", {})).accounts.find(({ label }) => label === "Ben")?.state).toBe("disconnected");

  await page.goto("about:blank");
  write.release();
  await sent;
  await engine.stop();
  await engine.start();
  expect(await engine.sizeOf("Ben")).toBeGreaterThan(size / 10);

  await page.goto(`/accounts/${ben}`);
  await expect(badge(page)).toHaveText("Disconnected");
  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: "Delete data on this device", exact: true }).click();
  await page.getByRole("dialog", { name: "Delete the data of this account?" }).getByRole("button", { name: "Delete data" }).click();
  await expect(page.getByRole("group", { name: "Account deleted from this device. Ben on Fixture site", exact: true })).toBeVisible();
  expect((await engine.ask("account list", {})).accounts.map(({ label }) => label)).toEqual(["Ada"]);
});

const deletes: ReadonlySet<string> = new Set(["account delete", "account delete-data"]);

const tries = async (engine: Engine) => (await engine.ask("activity device", {})).attempts.filter(({ action }) => deletes.has(action)).length;

const stateOf = async (engine: Engine, account: string) => (await engine.ask("account list", {})).accounts.find(({ selector }) => selector === account)?.state;

test("a person whose connection breaks during the removal is asked again before the data goes", async ({ page, shell, engine, assistant }) => {
  const ben = await engine.selectorOf("Ben");
  await page.goto(`/accounts/${ben}`);
  await expect(badge(page)).toHaveText("Connected");
  const write = await engine.hold("write");
  const sent = assistant.call("send_message", { account: ben, conversation: "c-1", text: "hello" });
  await write.reached();
  await (await ask(page)).getByRole("button", { name: "Remove and delete data" }).click();
  await expect.poll(() => stateOf(engine, ben)).toBe("disconnected");
  shell.end();
  await expect(page.locator("[data-part=use]")).toContainText("The account is removed, but its data is still on this device.");
  write.release();
  await sent;

  await page.getByRole("button", { name: "Try again" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete the data of this account?" });
  await expect(dialog).toBeVisible();
  expect(await tries(engine)).toBe(0);
  expect(await stateOf(engine, ben)).toBe("disconnected");
  await dialog.getByRole("button", { name: "Delete data" }).click();
  await expect(page.getByRole("group", { name: "Account deleted from this device. Ben on Fixture site", exact: true })).toBeVisible();
  expect(await stateOf(engine, ben)).toBeUndefined();
});

for (const [keeps, title] of [
  [true, "a person who keeps the files finds them in their folder, and the notice leads there"],
  [false, "a person who does not keep the files deletes their folder with the account"],
] as const) {
  test(title, async ({ page, engine }) => {
    const ben = await engine.selectorOf("Ben");
    const { folder } = await engine.ask("account files", { account: ben });
    const photo = path.join(folder, "photo.txt");
    await mkdir(folder, { recursive: true });
    await writeFile(photo, "a photo");
    await page.goto(`/accounts/${ben}`);
    await expect(badge(page)).toHaveText("Connected");
    const dialog = await ask(page);
    const keep = dialog.getByRole("checkbox", { name: "Keep the files in this folder", exact: true });
    await expect(keep).not.toBeChecked();
    if (keeps) await keep.click();
    await dialog.getByRole("button", { name: "Remove and delete data" }).click();
    const still = keeps ? ". The files are still in their folder." : "";
    const notice = page.getByRole("group", { name: `Account deleted from this device. Ben on Fixture site${still}`, exact: true });
    await expect(notice).toBeVisible();
    await expect(notice.getByRole("button", { name: "Open folder", exact: true })).toHaveCount(keeps ? 1 : 0);
    expect(await stateOf(engine, ben)).toBeUndefined();
    expect(existsSync(folder)).toBe(keeps);
    if (keeps) expect(readFileSync(photo, "utf8")).toBe("a photo");
  });
}

test.describe("an account that signs in again elsewhere", () => {
  test.use({ accounts: {} });

  const removedBen = async (page: Page, engine: Engine) => {
    const ben = await engine.signIn("Ben");
    await engine.ask("account disconnect", { account: ben });
    await page.goto(`/accounts/${ben}`);
    await expect(badge(page)).toHaveText("Disconnected");
    await page.getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitem", { name: "Delete data on this device", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toHaveAccessibleName("Delete the data of this account?");
    await page.waitForFunction(() => document.getAnimations().length === 0);
    return { ben, dialog };
  };

  test("keeps its data when a person removes it after a deletion that was refused", async ({ page, engine }) => {
    const { ben, dialog } = await removedBen(page, engine);
    expect(await engine.signIn("Ben", ben)).toBe(ben);
    await dialog.getByRole("button", { name: "Delete data", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("The account was connected again in the meantime, so nothing was deleted.");

    await page.getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitem", { name: "Remove account", exact: true }).click();
    await page.getByRole("dialog", { name: "Remove this account?" }).getByRole("button", { name: "Remove account", exact: true }).click();
    await expect(badge(page)).toHaveText("Disconnected");
    await expect(page.locator("[data-part=use]")).toHaveText("Assistants and apps cannot use this accountConnect again");
    await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(0);
    expect(await stateOf(engine, ben)).toBe("disconnected");
    expect(await tries(engine)).toBe(1);
  });

  test("closes the dialog under a pressed button, and the release neither removes nor deletes it", async ({ page, engine }) => {
    const { ben, dialog } = await removedBen(page, engine);
    await dialog.getByRole("button", { name: "Delete data", exact: true }).hover();
    await page.mouse.down();
    await engine.signIn("Ben", ben);
    await page.evaluate(() => void window.dispatchEvent(new Event("focus")));
    await expect(badge(page)).toHaveText("Connected");
    await page.mouse.up();
    await expect(dialog).toHaveCount(0);
    expect(await tries(engine)).toBe(0);
    expect(await stateOf(engine, ben)).toBe("active");
  });

  test("has neither its old limit nor its old active times after its data was deleted", async ({ page, engine }) => {
    const settingsOf = async (account: string) => {
      const [{ limits }, { rules }] = [await engine.ask("limit show", { account }), await engine.ask("schedule show", { account })];
      return { message: limits.find(({ name }) => name === "message")?.configured, times: rules.map(({ rule }) => `${rule.start} to ${rule.end}`) };
    };
    const ben = await engine.signIn("Ben");
    const { message } = await settingsOf(ben);
    if (message === undefined) throw new Error("The engine has no limit for messages.");
    await engine.ask("limit set", { account: ben, key: "class", name: "message", limit: 7, expectedRevision: message.revision });
    const { revision } = await engine.ask("schedule show", { account: ben });
    await engine.ask("schedule set", { account: ben, rules: [{ rule: { weekdays: ["monday"], start: "08:00", end: "18:00", zone: "Europe/Berlin", interval: 1, anchor: "2026-01-05" } }], expectedRevision: revision });
    expect(await settingsOf(ben)).toMatchObject({ message: { limit: 7 }, times: ["08:00 to 18:00"] });

    await page.goto(`/accounts/${ben}`);
    await (await ask(page)).getByRole("button", { name: "Remove and delete data" }).click();
    await expect(page.getByRole("group", { name: "Account deleted from this device. Ben on Fixture site", exact: true })).toBeVisible();

    const again = await engine.signIn("Ben");
    expect(again).not.toBe(ben);
    expect(await settingsOf(again)).toMatchObject({ message: { limit: message.limit }, times: [] });
  });
});

test("a double click on Try again tries once while a file cannot go", async ({ page, engine, assistant }) => {
  const ben = await engine.selectorOf("Ben");
  await assistant.call("get_conversation", { account: ben, id: "c-1" });
  await engine.block(ben);
  await page.goto(`/accounts/${ben}`);
  await expect(badge(page)).toHaveText("Connected");
  await (await ask(page)).getByRole("button", { name: "Remove and delete data" }).click();
  const again = page.getByRole("button", { name: "Try again" });
  await expect(page.locator("[data-part=use]")).toContainText("Your device did not let OwnMCP delete a file");
  await expect(again).toBeVisible();
  await page.waitForFunction(() => document.getAnimations().length === 0);
  const box = await again.boundingBox();
  if (box === null) throw new Error("The button has no box.");
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect.poll(() => tries(engine)).toBe(2);
  await expect(again).toBeVisible();
  await page.mouse.down({ clickCount: 2 });
  await page.mouse.up({ clickCount: 2 });
  await page.evaluate(() => new Promise((drawn) => requestAnimationFrame(() => requestAnimationFrame(drawn))));
  await expect(again).toBeVisible();

  await engine.unblock(ben);
  await again.click();
  await expect(page.getByRole("group", { name: "Account deleted from this device. Ben on Fixture site", exact: true })).toBeVisible();
  expect(await tries(engine)).toBe(3);
});
