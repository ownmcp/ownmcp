import { expect, sizeText, test } from "../fixture.ts";

test.use({ accounts: { Ada: "active", Ben: "active" } });

test("Storage shows the size that the engine reports for each account, and a row opens the page of its account", async ({ page, engine, assistant }) => {
  const ben = await engine.selectorOf("Ben");
  for (const id of ["c-1", "c-2", "c-3", "c-4", "c-5"]) await assistant.call("get_conversation", { account: ben, id });
  const [small, large] = [sizeText(await engine.sizeOf("Ada")), sizeText(await engine.sizeOf("Ben"))];
  expect(small).not.toBe(large);

  await page.goto("/settings/storage");
  const rows = page.getByRole("region", { name: "Your accounts" }).getByRole("listitem");
  await expect(rows).toHaveText([`Fixture siteAda${small}`, `Fixture siteBen${large}`]);
  await rows.filter({ hasText: "Ben" }).getByRole("link").click();
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", `/accounts/${ben}`);
  await expect(page.locator("[data-location]").getByText("Ben", { exact: true })).toBeVisible();
});
