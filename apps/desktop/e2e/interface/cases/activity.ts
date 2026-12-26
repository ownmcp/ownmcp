import { expect, test } from "../fixture.ts";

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
