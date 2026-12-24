import { type Engine, expect, test } from "../fixture.ts";

test.use({ accounts: { Ada: "active" } });

const scheduleOf = async ({ ask }: Engine, account: string) => {
  const { on, rules } = await ask("schedule show", { account });
  return { on, rules: rules.map(({ id, rule }) => ({ id, rule })) };
};

test("a switch turns the active times of an account off and on in the engine, and its rules stay", async ({ page, engine }) => {
  const ada = await engine.selectorOf("Ada");
  const { revision } = await engine.ask("schedule show", { account: ada });
  const everyDay = { weekdays: ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"], start: "00:00", end: "24:00", zone: "Asia/Tokyo", interval: 1, anchor: "2026-01-05" } as const;
  const mornings = { weekdays: ["monday", "wednesday", "friday"], start: "08:00", end: "12:00", zone: "Europe/Berlin", interval: 2, anchor: "2026-01-05", classes: ["message"] } as const;
  await engine.ask("schedule set", { account: ada, rules: [{ rule: everyDay }, { rule: mornings }], on: true, expectedRevision: revision });
  const before = await scheduleOf(engine, ada);

  await page.goto(`/accounts/${ada}`);
  const section = page.getByRole("region", { name: "Active times" });
  const only = section.getByRole("switch", { name: "Only act at these times" });
  await expect(only).toBeChecked();
  await expect(section.getByRole("listitem").first()).toHaveText("Every day, 00:00 to 24:00, Asia/Tokyo");
  await expect(section.getByRole("listitem").last()).toHaveText(/^message: Monday, Wednesday and Friday every 2 weeks, 08:00 to 12:00, Europe\/Berlin(Opens|Closes) .+ at \d\d:\d\d$/u);

  await only.click();
  await expect.poll(() => scheduleOf(engine, ada)).toEqual({ on: false, rules: before.rules });
  await expect(only).not.toBeChecked();
  await expect(only).not.toHaveAttribute("aria-readonly", "true");
  await only.click();
  await expect.poll(() => scheduleOf(engine, ada)).toEqual(before);
});
