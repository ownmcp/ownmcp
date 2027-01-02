import type { Page } from "@playwright/test";
import type { AccountState } from "@ownmcp.dev/contracts/grant";
import jsQR from "jsqr";
import { account, enroll, set, sites } from "./accounts.ts";
import { clipboard, copiedTexts, expect, running, settle, test } from "./fixture.ts";
import type { MockedShell } from "./ipc.ts";

const chats = { whatsapp: { ...sites.whatsapp, auth: "steps" } } as const;

const phone = (state: AccountState) => account("whatsapp-1", "+1 415 555 0132", "whatsapp", state);

const scanText = "On your phone, open Linked devices in WhatsApp, then tap Link a device.";

const typeText = "On your phone, open Linked devices in WhatsApp, tap Link a device, then Link with phone number instead.";

const hint = "If your phone already lists OwnMCP under Linked devices, remove it there before you try again.";

const contentOf = (mark: string) => `2@${mark.repeat(60)},${"k".repeat(44)},${"i".repeat(44)},${"s".repeat(44)}`;

const contents = { one: contentOf("a"), two: contentOf("b"), three: contentOf("c") } as const;

const shows = (id: string, action = scanText) =>
  ({
    state: "step",
    step: { kind: "display", id, place: { device: "other_device", destination: "Linked devices", action, outcome: "WhatsApp links OwnMCP" } },
    cutoff: { at: "2026-12-03T14:36:00.000Z", seconds: 60, source: "provider" },
  }) as const;

const codes = { one: { code: { qr: contents.one } }, two: { code: { qr: contents.two } }, three: { code: { qr: contents.three } }, typed: { code: { text: "K7QM-4XTD" } } };

const move = (page: Page, state: Parameters<MockedShell["moveSignIn"]>[0]) => page.evaluate((state) => window.ownmcpShell.moveSignIn(state), state);

const calls = (page: Page) => page.evaluate(() => window.ownmcpShell.signIns);

const begun = (page: Page, times = 1) => expect.poll(async () => (await calls(page)).starts.length).toBe(times);

const view = (page: Page) => {
  const dialog = page.getByRole("dialog");
  return {
    dialog,
    press: (name: string) => dialog.locator("[data-slot=dialog-footer]").getByRole("button", { name, exact: true }),
    code: dialog.getByRole("img", { name: "QR code" }),
    add: page.locator("header").getByRole("button", { name: "Add account", exact: true }),
    first: page.locator("[data-location]").getByRole("button", { name: "Add account", exact: true }),
    row: (label: string) => page.locator("[data-location]").getByRole("listitem").filter({ has: page.getByText(label, { exact: true }) }),
  };
};

const open = async (page: Page, accounts: MockedShell["access"]["accounts"] = []) => {
  await page.goto("/accounts");
  await enroll(page, accounts, chats);
  await set(page, { codes });
  await running(page);
  await expect(page.getByText("Starting OwnMCP", { exact: true })).toHaveCount(0);
  return view(page);
};

const scanned = async (page: Page) => {
  const picture = (await page.locator("[data-part=qr]").screenshot({ scale: "css" })).toString("base64");
  const reader = await page.context().newPage();
  const { data, width, height } = await reader.evaluate(async (picture) => {
    const image = new Image();
    image.src = `data:image/png;base64,${picture}`;
    await image.decode();
    const canvas = Object.assign(document.createElement("canvas"), { width: image.width, height: image.height });
    const context = canvas.getContext("2d");
    if (context === null) throw new Error("This browser draws no canvas.");
    context.drawImage(image, 0, 0);
    return { data: [...context.getImageData(0, 0, image.width, image.height).data], width: image.width, height: image.height };
  }, picture);
  await reader.close();
  return jsQR(Uint8ClampedArray.from(data), width, height)?.data ?? null;
};

const linking = async (page: Page) => {
  const shown = await open(page);
  await shown.first.click();
  await expect(shown.dialog).toHaveAccessibleName("Connect WhatsApp");
  await begun(page);
  await move(page, shows("one"));
  await expect(shown.code).toBeVisible();
  return shown;
};

test("the list of sites stays inside its dialog in a narrow window", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 720 });
  const { add, dialog } = await open(page, [account("linkedin-1", "alex-morgan-consulting-for-small-and-medium-sized-companies", "linkedin", "active"), phone("active")]);
  await add.click();
  await settle(page);
  const [frame, list] = await Promise.all([dialog.boundingBox(), dialog.getByRole("list").boundingBox()]);
  if (frame === null || list === null) throw new Error("The dialog shows no list.");
  expect(frame.x + frame.width - list.x - list.width).toBe(list.x - frame.x);
});

test("a code to scan opens without a step before it, and a phone reads it", async ({ page }) => {
  const { dialog } = await linking(page);
  await expect(dialog).toHaveAccessibleName("Scan with WhatsApp");
  await expect(dialog).toHaveAccessibleDescription(scanText);
  await expect(dialog.getByRole("button")).toHaveText(["Cancel", ""]);
  expect(await scanned(page)).toBe(contents.one);
  expect((await calls(page)).starts).toEqual([{ integration: "whatsapp" }]);
});

test("a code that the bridge replaces changes in its place", async ({ page }) => {
  const { code } = await linking(page);
  await settle(page);
  const place = await code.boundingBox();
  await move(page, shows("two"));
  await expect.poll(() => scanned(page)).toBe(contents.two);
  expect(await code.boundingBox()).toEqual(place);
});

test.describe("a code that runs out", () => {
  test("is followed by a new sign-in with a new code, while its dialog stays as it is", async ({ page }) => {
    const { dialog, code } = await linking(page);
    await settle(page);
    const place = await dialog.boundingBox();
    await move(page, { state: "expired", source: "provider" });
    await begun(page, 2);
    await expect(code).toHaveCount(0);
    await expect(dialog).toHaveAccessibleName("Scan with WhatsApp");
    expect(await dialog.boundingBox()).toEqual(place);
    await move(page, shows("two"));
    await expect.poll(() => scanned(page)).toBe(contents.two);
    await move(page, { state: "expired", source: "engine" });
    await begun(page, 3);
    await move(page, shows("three"));
    await expect.poll(() => scanned(page)).toBe(contents.three);
  });

  test("is followed by a sign-in for the same account", async ({ page }) => {
    const { row, dialog, code } = await open(page, [phone("signedOut")]);
    await row("+1 415 555 0132").locator("[data-part=step]").getByRole("button").click();
    await begun(page);
    await move(page, shows("one"));
    await expect(code).toBeVisible();
    await expect(dialog).toHaveAccessibleDescription(`${scanText} Sign in with your account +1 415 555 0132.`);
    await move(page, { state: "expired", source: "provider" });
    await expect.poll(async () => (await calls(page)).starts).toEqual([1, 2].map(() => ({ integration: "whatsapp", account: "whatsapp-1" })));
  });

  const expires = async (page: Page, times: number) => {
    const before = (await calls(page)).starts.length;
    for (let renewals = 1; renewals <= times; renewals += 1) {
      await move(page, { state: "expired", source: "provider" });
      await begun(page, before + renewals);
      await move(page, shows("one"));
      await expect(page.getByRole("img", { name: "QR code" })).toBeVisible();
    }
  };

  test("five times in a row ends there, and asks for no further code overnight", async ({ page }) => {
    await page.clock.install();
    const { dialog, press } = await linking(page);
    await expires(page, 5);
    await move(page, { state: "expired", source: "provider" });
    await expect(dialog).toHaveAccessibleName("Sign-in to WhatsApp did not finish");
    await expect(dialog).toHaveAccessibleDescription(`The time for this sign-in ran out before you were signed in. ${hint}`);
    await page.clock.runFor("08:00:00");
    expect((await calls(page)).starts).toHaveLength(6);
    await press("Try again").click();
    await begun(page, 7);
    await move(page, shows("one"));
    await expires(page, 5);
  });

  test("is renewed five times again after the phone used one", async ({ page }) => {
    const { code } = await linking(page);
    await expires(page, 5);
    await move(page, { state: "checking", step: shows("one").step });
    await expect(code).toHaveCount(0);
    await expires(page, 5);
  });

  test("before any code was there ends the sign-in", async ({ page }) => {
    const { first, dialog } = await open(page);
    await first.click();
    await expect(dialog).toHaveAccessibleName("Connect WhatsApp");
    await begun(page);
    await move(page, { state: "expired", source: "engine" });
    await expect(dialog).toHaveAccessibleName("Sign-in to WhatsApp did not finish");
    await expect(dialog).toHaveAccessibleDescription("The time for this sign-in ran out before you were signed in.");
    expect((await calls(page)).starts).toHaveLength(1);
  });
});

test.describe("a sign-in that showed a code and", () => {
  const ends = [
    ["is refused", { state: "refused" }, "WhatsApp did not accept this sign-in.", ["Close", "Try again", ""]],
    ["was tried too often", { refused: { _tag: "Cooldown", until: new Date(2099, 11, 3, 15, 0).toISOString(), untilOrigin: "core" } }, /^OwnMCP waits a while before the next try\. You can sign in again at 15:00 on .+\. If your phone/u, ["Close", ""]],
    ["loses its bridge", { refused: { _tag: "SessionUnavailable", signIn: true } }, 'The connection to WhatsApp ended before you were signed in. You can select "Try again".', ["Close", "Try again", ""]],
    ["loses the network", { refused: { _tag: "NetworkUnavailable" } }, "OwnMCP could not connect. Check your internet connection.", ["Close", "Try again", ""]],
  ] as const;

  for (const [name, end, text, buttons] of ends) {
    test(`${name} ends there, and says what may be left on the phone`, async ({ page }) => {
      const { dialog } = await linking(page);
      await move(page, end);
      await expect(dialog).toHaveAccessibleName("Sign-in to WhatsApp did not finish");
      await expect(dialog).toHaveAccessibleDescription(typeof text === "string" ? `${text} ${hint}` : text);
      await expect(dialog.getByRole("button")).toHaveText([...buttons]);
      expect((await calls(page)).starts).toHaveLength(1);
    });
  }

  test("is tried again says nothing about the phone until it shows a code", async ({ page }) => {
    const { dialog, press } = await linking(page);
    await move(page, { state: "refused" });
    await press("Try again").click();
    await expect(dialog).toHaveAccessibleName(/^(?:Connect|Scan with) WhatsApp$/u);
    await begun(page, 2);
    await move(page, { state: "refused" });
    await expect(dialog).toHaveAccessibleDescription("WhatsApp did not accept this sign-in.");
  });
});

for (const [name, button] of [["Cancel", "Cancel"], ["the cross", "Close"]] as const) {
  test(`${name} ends the sign-in, and no new one starts`, async ({ page }) => {
    const { dialog } = await linking(page);
    await dialog.getByRole("button", { name: button, exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect.poll(async () => (await calls(page)).cancels).toHaveLength(1);
    await expect(page.getByText(hint)).toHaveCount(0);
    expect((await calls(page)).starts).toHaveLength(1);
  });
}

test("Cancel after the phone used the code leaves a row that says what may be left there", async ({ page }) => {
  const { dialog, press, row } = await linking(page);
  await move(page, { state: "checking", step: shows("one").step });
  await expect(dialog).toHaveAccessibleName("Checking your sign-in");
  await press("Cancel").click();
  await expect(dialog).toHaveCount(0);
  await expect(row("WhatsApp")).toContainText(`You cancelled this sign-in. ${hint}`);
});

test("a code to type stands with its time, and a click copies it", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-12-03T14:33:00.000Z"));
  const { first, dialog } = await open(page);
  await clipboard(page, true);
  await first.click();
  await move(page, shows("typed", typeText));
  await expect(dialog).toHaveAccessibleName("Enter this code in WhatsApp");
  await expect(dialog).toHaveAccessibleDescription(typeText);
  const time = await page.evaluate(() => new Date("2026-12-03T14:36:00.000Z").toTimeString().slice(0, 5));
  await expect(dialog.getByRole("status")).toHaveText(`The code works until ${time}.`);
  await dialog.getByText("K7QM-4XTD", { exact: true }).click();
  await expect(dialog.getByRole("status")).toHaveText(`Copied. The code works until ${time}.`);
  expect(await copiedTexts(page)).toEqual(["K7QM-4XTD"]);
});

test("a code that was used leaves the dialog, which says what OwnMCP does and closes by itself", async ({ page }) => {
  const { dialog, code } = await linking(page);
  await move(page, { state: "checking", step: shows("one").step });
  await expect(dialog).toHaveAccessibleName("Checking your sign-in");
  await expect(code).toHaveCount(0);
  await move(page, { state: "checking" });
  await expect(dialog).toHaveAccessibleName("Saving your sign-in");
  await enroll(page, [phone("active")], chats);
  await move(page, { state: "connected", account: "whatsapp-1" });
  await expect(dialog).toHaveCount(0);
});

test.describe("another way to sign in", () => {
  const offers = (shown: ReturnType<typeof shows>, id: string, label: string) => ({ ...shown, step: { ...shown.step, ways: [{ id, label }] } }) as const;
  const scans = (id: string) => offers(shows(id), "number", "Use a phone number instead");
  const types = offers(shows("typed", typeText), "code", "Scan a code instead");

  const shown = async (page: Page) => {
    const view = await linking(page);
    await move(page, scans("two"));
    await expect.poll(() => scanned(page)).toBe(contents.two);
    return { ...view, number: view.press("Use a phone number instead"), back: view.press("Scan a code instead") };
  };

  test("takes the place of the code, and the way back too", async ({ page }) => {
    const { dialog, code, number, back } = await shown(page);
    await settle(page);
    const place = await dialog.boundingBox();
    await number.click();
    await expect(code).toHaveCount(0);
    await expect(number).toBeDisabled();
    await expect(dialog).toHaveAccessibleName("Connect WhatsApp");
    await expect(dialog).toHaveAccessibleDescription("OwnMCP contacts WhatsApp. This can take a few seconds.");
    await move(page, types);
    await expect(dialog).toHaveAccessibleName("Enter this code in WhatsApp");
    await expect(number).toHaveCount(0);
    await back.click();
    await expect(back).toBeDisabled();
    await move(page, scans("three"));
    await expect.poll(() => scanned(page)).toBe(contents.three);
    await settle(page);
    expect(await dialog.boundingBox()).toEqual(place);
    expect(await calls(page)).toMatchObject({ starts: [{ integration: "whatsapp" }], replies: [{ step: "two", way: "number" }, { step: "typed", way: "code" }] });
  });

  test("leaves no device on the phone when the person cancels after the choice", async ({ page }) => {
    const { dialog, number, press } = await shown(page);
    await number.click();
    await expect(number).toBeDisabled();
    await press("Cancel").click();
    await expect(dialog).toHaveCount(0);
    await expect.poll(async () => (await calls(page)).cancels).toHaveLength(1);
    await expect(page.getByText(hint)).toHaveCount(0);
  });

  test("can be chosen again after a choice that failed, and the code still counts", async ({ page }) => {
    const { code, number, press, row } = await shown(page);
    await set(page, { replyRefusal: { _tag: "NetworkUnavailable" } });
    await number.click();
    await expect.poll(async () => (await calls(page)).replies).toHaveLength(1);
    await expect(number).toBeEnabled();
    await expect(code).toBeVisible();
    await move(page, { state: "checking", step: scans("two").step });
    await expect(code).toHaveCount(0);
    await press("Cancel").click();
    await expect(row("WhatsApp")).toContainText(hint);
  });

  test("ends with its time, and no new sign-in starts with a code to scan", async ({ page }) => {
    const { dialog, number } = await shown(page);
    await number.click();
    await move(page, types);
    await expect(dialog).toHaveAccessibleName("Enter this code in WhatsApp");
    await move(page, { state: "expired", source: "provider" });
    await expect(dialog).toHaveAccessibleName("Sign-in to WhatsApp did not finish");
    expect((await calls(page)).starts).toHaveLength(1);
  });

  test("keeps its button while a new code is on its way", async ({ page }) => {
    const { code, number } = await shown(page);
    await move(page, { state: "expired", source: "provider" });
    await begun(page, 2);
    await expect(code).toHaveCount(0);
    await expect(number).toBeDisabled();
    await move(page, scans("three"));
    await expect(number).toBeEnabled();
  });
});

test("a code that the engine keeps back has a way out", async ({ page }) => {
  const { first, dialog } = await open(page);
  await set(page, { codes: { one: { refused: { _tag: "GrantDenied" } } } });
  await first.click();
  await begun(page);
  await move(page, shows("one"));
  await expect(dialog).toHaveAccessibleName("OwnMCP cannot show the code");
  await expect(dialog).toHaveAccessibleDescription("Quit OwnMCP, open it again and repeat the sign-in.");
});

test("a sign-in that another program started shows its code once the person opens it", async ({ page }) => {
  const { row, dialog, code } = await open(page, [phone("signedOut")]);
  await set(page, { signInOpens: shows("one") });
  await page.evaluate(() => window.ownmcpShell.signInStartsElsewhere({ integration: "whatsapp", account: "whatsapp-1" }));
  await page.evaluate(() => void window.dispatchEvent(new Event("focus")));
  await row("+1 415 555 0132").getByRole("button", { name: "Continue" }).click();
  await expect(code).toBeVisible();
  expect(await scanned(page)).toBe(contents.one);
  expect((await calls(page)).starts).toEqual([]);
  await expect(dialog).toHaveAccessibleName("Scan with WhatsApp");
});
