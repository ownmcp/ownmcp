import { type Engine, expect, test } from "../fixture.ts";

test.use({ accounts: { Ada: "active" } });

for (const { locale, timezoneId, day, time } of [
  { locale: "en-US", timezoneId: "America/Los_Angeles", day: "30 November", time: "5:30 PM" },
  { locale: "zh-Hant-TW", timezoneId: "Asia/Taipei", day: "1 December", time: "9:30 AM" },
  { locale: "ar-EG-u-hc-h23-nu-arab", timezoneId: "Africa/Cairo", day: "١ December", time: "٠٣:٣٠" },
]) {
  test.describe(`on a device with ${locale} in ${timezoneId}`, () => {
    test.use({ locale, timezoneId });

    test.describe("at half past one in the night of 1 December in UTC", () => {
      test.use({ at: "2026-12-01T01:30:00.000Z" });

      test("an entry has the day, the time and the digits of the device, in an English page", async ({ page, engine }) => {
        await engine.ask("account pause", { account: await engine.selectorOf("Ada") });
        await page.clock.setFixedTime("2026-12-10T12:00:00.000Z");
        await page.goto("/activity");
        await expect(page.locator("[data-part=group] h2")).toHaveText(`You, ${day}`);
        await expect(page.locator("[data-entry]")).toHaveCount(1);
        await expect(page.locator("[data-entry] > span").first()).toHaveText(time);
        await expect(page.locator("html")).toHaveAttribute("lang", "en");
        await expect(page.locator("html")).toHaveAttribute("dir", "ltr");
      });
    });

    test.describe("eleven days before", () => {
      test.use({ at: "2026-11-20T01:30:00.000Z" });

      test("an opening has the day and the time of the zone that its rule names", async ({ page, engine }) => {
        const ada = await engine.selectorOf("Ada");
        const { revision } = await engine.ask("schedule show", { account: ada });
        const tuesdays = { weekdays: ["tuesday"], start: "09:30", end: "18:00", zone: "Asia/Taipei", interval: 1, anchor: "2026-01-05" } as const;
        await engine.ask("schedule set", { account: ada, rules: [{ rule: tuesdays }], on: true, closedDates: ["2026-11-24"], expectedRevision: revision });
        await page.goto(`/accounts/${ada}`);
        await expect(page.getByRole("region", { name: "Active times" }).getByRole("listitem").first()).toHaveText("Tuesday, 09:30 to 18:00, Asia/TaipeiOpens 1 December at 09:30");
      });
    });
  });
}

const limitsIn = async ({ ask }: Engine, account: string) => Object.fromEntries((await ask("limit show", { account })).limits.map(({ key, name, configured }) => [name ?? key, configured]));

const setTo = async (engine: Engine, account: string, name: string, limit: number) => {
  const revision = (await limitsIn(engine, account))[name]?.revision;
  if (revision === undefined) throw new Error(`The engine has no limit for ${name}.`);
  await engine.ask("limit set", { account, key: "class", name, limit, expectedRevision: revision });
};

const lowered = async (engine: Engine, account: string) => {
  await setTo(engine, account, "message", 10);
  await setTo(engine, account, "message", 6);
};

test("a limit comes back from Activity after a change of another limit, and the same restore a second time changes nothing", async ({ page, engine }) => {
  const ada = await engine.selectorOf("Ada");
  await lowered(engine, ada);
  const [source] = (await engine.ask("activity list", { account: ada })).changes;
  if (source === undefined) throw new Error("The engine has no change.");
  await page.goto("/activity");
  const button = page.getByRole("button", { name: "Restore: Changed the Fixture site limit for message from 10 to 6 a week" });
  await expect(button).toBeVisible();
  await setTo(engine, ada, "read", 3);
  await button.click();
  await expect(page.locator("[data-entry]").first()).toContainText("Restored the Fixture site limit for message to 10 a week");
  await expect(button).toHaveCount(0);
  const after = await limitsIn(engine, ada);
  expect([after["message"]?.limit, after["read"]?.limit]).toEqual([10, 3]);
  await expect(engine.ask("limit set", { account: ada, key: "class", name: "message", expectedRevision: source.after, reverses: source.change })).rejects.toMatchObject({ _tag: "SettingsConflict" });
  expect(await limitsIn(engine, ada)).toEqual(after);
});

test("a limit that changed elsewhere stays when the open page restores an older value", async ({ page, engine }) => {
  const ada = await engine.selectorOf("Ada");
  await lowered(engine, ada);
  await page.goto("/activity");
  const button = page.getByRole("button", { name: "Restore: Changed the Fixture site limit for message from 10 to 6 a week" });
  await expect(button).toBeVisible();
  await setTo(engine, ada, "message", 8);
  await button.click();
  await expect(page.getByRole("status").filter({ hasText: "nothing was restored" })).toHaveText(/^You changed this limit to 8 a week at .+, so nothing was restored\.$/u);
  await expect(button).toHaveCount(0);
  expect((await limitsIn(engine, ada))["message"]?.limit).toBe(8);
});

test("active times come back from Activity, and the other rule keeps its new hours", async ({ page, engine }) => {
  const ada = await engine.selectorOf("Ada");
  const mondays = (start: string, end: string) => ({ weekdays: ["monday"], start, end, zone: "Europe/Berlin", interval: 1, anchor: "2026-01-05" }) as const;
  const hoursIn = async () => (await engine.ask("schedule show", { account: ada })).rules.map(({ rule }) => `${rule.start} to ${rule.end}`);
  const change = async (index: number, to: ReturnType<typeof mondays>) => {
    const held = (await engine.ask("schedule show", { account: ada })).rules[index];
    if (held === undefined) throw new Error(`The engine has no rule ${index}.`);
    await engine.ask("schedule set", { account: ada, ruleId: held.id, rule: to, expectedRevision: held.revision });
  };
  const { revision } = await engine.ask("schedule show", { account: ada });
  await engine.ask("schedule set", { account: ada, rules: [{ rule: mondays("08:00", "12:00") }, { rule: mondays("13:00", "17:00") }], on: true, expectedRevision: revision });
  await change(0, mondays("09:00", "11:00"));
  const [source] = (await engine.ask("activity list", { account: ada })).changes;
  if (source === undefined) throw new Error("The engine has no change.");
  await change(1, mondays("14:00", "18:00"));
  await page.goto("/activity");
  const button = page.locator(`[data-entry="settings ${ada} ${source.change}"]`).getByRole("button", { name: "Restore: Changed the active times of Fixture site" });
  await button.click();
  await expect(page.locator("[data-entry]").first()).toContainText("Restored the active times of Fixture site");
  await expect(button).toHaveCount(0);
  expect(await hoursIn()).toEqual(["08:00 to 12:00", "14:00 to 18:00"]);
});

test.describe("with a second account", () => {
  test.use({ accounts: { Ada: "active", Ben: "active" } });

  test("Show activity leads to the entries of one account, a restore there leaves the other account alone, and what was sent stays after a deletion", async ({ page, engine, assistant }) => {
    const [ada, ben] = [await engine.selectorOf("Ada"), await engine.selectorOf("Ben")];
    for (const account of [ada, ben]) {
      await assistant.call("send_message", { account, conversation: "c-1", text: "hello" });
      await lowered(engine, account);
      await engine.ask("account pause", { account });
    }
    await page.goto(`/accounts/${ben}`);
    await page.getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitem", { name: "Show activity", exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/activity/${ben}$`, "u"));
    await expect(page.locator("[data-part=account]")).toHaveText("Fixture site, Ben");
    const entries = page.locator("[data-entry]");
    await expect(entries).toHaveText([/Paused the Fixture site account$/u, /from 10 to 6 a weekRestore$/u, /to 10 a week$/u, /Used “Send message” on Fixture site$/u]);

    await page.getByRole("button", { name: "Restore: Changed the Fixture site limit for message from 10 to 6 a week" }).click();
    await expect(entries.first()).toContainText("Restored the Fixture site limit for message to 10 a week");
    await expect(entries.first().getByRole("button", { name: /^Details/u })).toBeFocused();
    expect([(await limitsIn(engine, ada))["message"]?.limit, (await limitsIn(engine, ben))["message"]?.limit]).toEqual([6, 10]);

    await engine.ask("account disconnect", { account: ben });
    await engine.ask("account delete-data", { account: ben, classes: ["mirror", "browser"] });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.getByText("This account is no longer in OwnMCP. What was sent with it stays in this list.")).toBeVisible();
    await expect(entries.last()).toHaveText(/Used “Send message” on Fixture site$/u);
    await expect(page.locator("[data-entry^=settings]")).toHaveCount(0);
  });
});
