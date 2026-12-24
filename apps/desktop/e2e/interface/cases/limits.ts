import { type Engine, expect, test } from "../fixture.ts";

test.use({ accounts: { Ada: "active", Ben: "active" } });

const limitsIn = async ({ ask }: Engine, account: string) => Object.fromEntries((await ask("limit show", { account })).limits.map(({ key, name, configured }) => [name ?? key, configured.limit]));

test("a slider changes the limit of its account in the engine, and a limit changed elsewhere is not overwritten", async ({ page, engine }) => {
  const [ada, ben] = [await engine.selectorOf("Ada"), await engine.selectorOf("Ben")];
  const before = await limitsIn(engine, ada);
  await page.goto(`/accounts/${ada}`);
  const row = page.getByRole("region", { name: "Limits" }).getByRole("listitem").filter({ hasText: "message" });
  const slider = page.getByRole("slider", { name: "message", exact: true });
  await expect(row).toHaveText("message20 a week");

  await slider.press("PageUp");
  await expect.poll(() => limitsIn(engine, ada)).toEqual({ ...before, message: 25 });
  await expect(row).toHaveText("message25 a week");
  expect(await limitsIn(engine, ben)).toEqual(before);

  const { limits } = await engine.ask("limit show", { account: ada });
  const held = limits.find(({ name }) => name === "message");
  if (held === undefined) throw new Error("The engine has no limit for messages.");
  await engine.ask("limit set", { account: ada, key: "class", name: "message", limit: 7, expectedRevision: held.configured.revision });
  await slider.press("End");
  await expect(row).toHaveText("message7 a weekThis limit was changed somewhere else, so your change was not saved. The slider shows the current value.");
  expect(await limitsIn(engine, ada)).toEqual({ ...before, message: 7 });
});
