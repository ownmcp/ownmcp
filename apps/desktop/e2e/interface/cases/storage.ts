import { expect, test } from "../fixture.ts";

test.use({ accounts: { Ada: "active", Ben: "active" } });

test("Storage shows the size that the engine reports for each account, and a row opens the page of its account", async ({ page, engine, assistant }) => {
  const [ada, ben] = [await engine.selectorOf("Ada"), await engine.selectorOf("Ben")];
  for (const id of ["c-1", "c-2", "c-3", "c-4", "c-5"]) await assistant.call("get_conversation", { account: ben, id });
  const { accounts } = await engine.ask("storage show", {});
  const sizeOf = (selector: string) => {
    const { apparent } = accounts.find((account) => account.selector === selector) ?? {};
    if (typeof apparent !== "number") throw new Error(`The engine reports no size for ${selector}.`);
    return `${Math.round(apparent / 1000)} KB`;
  };
  expect(sizeOf(ada)).not.toBe(sizeOf(ben));

  await page.goto("/settings/storage");
  const rows = page.getByRole("region", { name: "Your accounts" }).getByRole("listitem");
  await expect(rows).toHaveText([`Fixture siteAda${sizeOf(ada)}`, `Fixture siteBen${sizeOf(ben)}`]);
  await rows.filter({ hasText: "Ben" }).getByRole("link").click();
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", `/accounts/${ben}`);
  await expect(page.locator("[data-location]").getByText("Ben", { exact: true })).toBeVisible();
});
