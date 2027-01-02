import type { Page } from "@playwright/test";
import { type Engine, expect, refusedAs, sizeText, test } from "../fixture.ts";

test.use({ accounts: { Ada: "active", Ben: "active" } });

const badge = (page: Page) => page.locator("[data-location]").locator("[data-slot=badge]");

const removeBen = async (page: Page, engine: Engine) => {
  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: "Remove account", exact: true }).click();
  await page.getByRole("dialog", { name: "Remove this account?" }).getByRole("button", { name: "Remove account", exact: true }).click();
  await expect.poll(async () => (await engine.ask("account list", {})).accounts.find(({ label }) => label === "Ben")?.state).toBe("disconnected");
};

test("a person removes an account: a message on its way arrives, then no assistant can use the account, and its data stays", async ({ page, engine, assistant }) => {
  const [ada, ben] = [await engine.selectorOf("Ada"), await engine.selectorOf("Ben")];
  const send = (account: string) => assistant.call("send_message", { account, conversation: "c-1", text: "hello" });
  await page.goto(`/accounts/${ben}`);
  await expect(badge(page)).toHaveText("Connected");
  const size = await engine.sizeOf("Ben");

  const write = await engine.hold("write");
  const sent = send(ben);
  await write.reached();
  await removeBen(page, engine);
  write.release();
  expect(await sent).toMatchObject({ structuredContent: { id: "c-1-m2" } });
  await expect(badge(page)).toHaveText("Disconnected");

  expect(await send(ben)).toMatchObject(refusedAs("AccountDisconnected"));
  expect(await send(ada)).toMatchObject({ structuredContent: { id: "c-1-m3" } });

  await page.getByRole("navigation", { name: "Sections" }).getByRole("link", { name: "Integrations" }).click();
  await expect(page.getByRole("listitem").filter({ hasText: "Ben" }).locator("[data-slot=badge]")).toHaveText("Disconnected");

  await page.goto("/settings/storage");
  const kept = await engine.sizeOf("Ben");
  expect(kept).toBeGreaterThan(size / 10);
  await expect(page.getByRole("region", { name: "Your accounts" }).getByRole("listitem").filter({ hasText: "Ben" })).toHaveText(`Fixture siteBen${sizeText(kept)}`);
});

test("a read that runs while a person removes its account is refused, also when the site answers in time", async ({ page, engine, assistant }) => {
  const ben = await engine.selectorOf("Ben");
  await page.goto(`/accounts/${ben}`);
  const read = await engine.hold("read");
  const answer = assistant.call("get_conversation", { account: ben, id: "c-1" });
  await read.reached();
  await removeBen(page, engine);
  read.release();
  expect(await answer).toMatchObject(refusedAs("AccountDisconnected"));
  await expect(badge(page)).toHaveText("Disconnected");
});
