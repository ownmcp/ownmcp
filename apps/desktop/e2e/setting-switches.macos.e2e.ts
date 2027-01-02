import type { Page } from "@playwright/test";
import { heldReplies, release, set } from "./accounts.ts";
import { expect, running, settle, test } from "./fixture.ts";

const open = async (page: Page, settings = { autostart: true, updates: true }) => {
  await page.goto("/settings");
  await set(page, { settings });
  await running(page);
  const shown = {
    autostart: page.getByRole("switch", { name: "Open at login" }),
    updates: page.getByRole("switch", { name: "Update automatically" }),
    alert: page.getByRole("alert"),
    changes: () => page.evaluate(() => window.ownmcpShell.settingChanges),
  };
  await expect(shown.updates).toBeEnabled();
  return shown;
};

for (const [from, to] of [
  [true, false],
  [false, true],
] as const) {
  test(`"Update automatically" turns ${to ? "on" : "off"}, changes nothing else, and shows it at the next visit`, async ({ page }) => {
    const { autostart, updates, changes } = await open(page, { autostart: !from, updates: from });
    await expect(updates).toBeChecked({ checked: from });
    await updates.click();
    await expect(updates).toBeChecked({ checked: to });
    await expect(updates).toBeEnabled();
    await expect(autostart).toBeChecked({ checked: !from });
    expect(await changes()).toEqual([{ updates: to }]);
    await page.getByRole("link", { name: "Integrations", exact: true }).click();
    await expect(updates).toHaveCount(0);
    await page.getByRole("link", { name: "Settings", exact: true }).click();
    await expect(updates).toBeEnabled();
    await expect(updates).toBeChecked({ checked: to });
  });
}

for (const [setting, name, reason] of [
  ["updates", "Update automatically", 'Your device did not let OwnMCP save this change. Check that it has free space. Use the "Update automatically" switch again.'],
  ["autostart", "Open at login", "Your device refused to make this change. Check login items in your device settings."],
] as const) {
  test(`"${name}" stays as it was when the change is refused, says why, and works the next time`, async ({ page }) => {
    const shown = await open(page);
    await set(page, { settingRefusal: { _tag: "SettingRefused", setting } });
    await shown[setting].click();
    await expect(shown.alert).toHaveText(`Changing "${name}" did not finish. ${reason}`);
    await expect(shown[setting]).toBeEnabled();
    await expect(shown[setting]).toBeChecked();
    await set(page, { settingRefusal: null });
    await shown[setting].click();
    await expect(shown[setting]).not.toBeChecked();
    await expect(shown.alert).toHaveCount(0);
  });
}

test("both switches can change at the same time, each waits only for its own answer", async ({ page }) => {
  const { autostart, updates, changes } = await open(page);
  await set(page, { holding: ["settings set"] });
  await updates.click();
  await expect(updates).toHaveAttribute("aria-readonly", "true");
  await expect(autostart).not.toHaveAttribute("aria-readonly");
  await autostart.click();
  await expect(autostart).toHaveAttribute("aria-readonly", "true");
  await expect.poll(() => heldReplies(page)).toBe(2);
  await release(page);
  await expect(updates).not.toHaveAttribute("aria-readonly");
  await expect(autostart).not.toHaveAttribute("aria-readonly");
  await expect(updates).not.toBeChecked();
  await expect(autostart).not.toBeChecked();
  expect(await changes()).toEqual([{ updates: false }, { autostart: false }]);
});

for (const [setting, name] of [
  ["autostart", "Open at login"],
  ["updates", "Update automatically"],
] as const)
  for (const [way, press] of [
    ["Space", (page: Page) => page.keyboard.press("Space")],
    ["a click", (page: Page) => page.getByRole("switch", { name }).click()],
  ] as const)
    test(`"${name}" keeps the focus after ${way} and takes no second press until the change is saved`, async ({ page }) => {
      const shown = await open(page);
      const { [setting]: changed, changes } = shown;
      await set(page, { holding: ["settings set"] });
      await changed.focus();
      await press(page);
      await expect.poll(() => heldReplies(page)).toBe(1);
      await settle(page);
      await expect(changed).toBeFocused();
      await expect(changed).toHaveAttribute("aria-readonly", "true");
      await press(page);
      await settle(page);
      expect(await heldReplies(page)).toBe(1);
      await release(page);
      await expect(changed).not.toHaveAttribute("aria-readonly");
      await expect(changed).not.toBeChecked();
      await expect(changed).toBeFocused();
      expect(await changes()).toEqual([{ [setting]: false }]);
      await page.keyboard.press("Space");
      await expect(changed).toBeChecked();
    });

test("the switches wait while the engine is stopped", async ({ page }) => {
  const { autostart, updates } = await open(page);
  await running(page, "stopped");
  await expect(updates).toBeDisabled();
  await expect(autostart).toBeDisabled();
});
