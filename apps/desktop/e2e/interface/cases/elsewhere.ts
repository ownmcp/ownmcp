import { expect, test } from "../fixture.ts";

test.use({ accounts: { Ada: "active" } });

test("the open page of an account shows within a minute that it was paused and disconnected elsewhere", async ({ page, engine }) => {
  const account = await engine.selectorOf("Ada");
  await page.clock.install();
  await page.goto(`/accounts/${account}`);
  const use = page.getByRole("switch", { name: "Assistants and apps can use this account" });
  await expect(use).toBeChecked();

  await engine.ask("account pause", { account });
  await page.clock.fastForward("01:00");
  await expect(use).not.toBeChecked();
  await expect(page.getByText("Paused", { exact: true })).toBeVisible();

  await engine.ask("account disconnect", { account });
  await page.clock.fastForward("01:00");
  await expect(use).toHaveCount(0);
  await expect(page.getByText("Disconnected", { exact: true })).toBeVisible();
  await expect(page.getByText("Assistants and apps cannot use this account", { exact: true })).toBeVisible();
});
