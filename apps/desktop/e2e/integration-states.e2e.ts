import type { Page } from "@playwright/test";
import { account, enroll, enter, heldReplies, release, reread, set, sites } from "./accounts.ts";
import { clipboard, copiedTexts, expect, running, settle, test } from "./fixture.ts";
import type { MockedShell } from "./ipc.ts";

type Registry = NonNullable<MockedShell["registry"]>;

type Entry = Registry["integrations"][number];

type Failure = NonNullable<Registry["failure"]>;

const { linkedin } = sites;

const { logo } = linkedin;

const both = { linkedin, x: { label: "X", logo, actions: [] } };

const xEntry = { integration: "x", label: "X", logo, auth: "browserSession", needsNewerApp: false, switchedOff: false } as const satisfies Entry;

const linkedinEntry = { ...xEntry, integration: "linkedin", label: "LinkedIn", version: "1.0.0" } as const satisfies Entry;

const checkedAt = "2026-12-28T14:10:00.000Z";

const absent = { needsUpdate: { ...xEntry, needsNewerApp: true }, switchedOff: { ...xEntry, switchedOff: true }, neither: xEntry } as const;

const told = (x: Entry, failure?: Failure): Registry => ({ integrations: [linkedinEntry, x], checkedAt, ...(failure === undefined ? {} : { failure }) });

const xAccount = { selector: "alexmorgan", label: "@alexmorgan", integration: "x", state: "active" } as const;

const linkedinAccount = account("alex-morgan", "alex-morgan", "linkedin", "active");

type Start = { readonly registry: Registry | null; readonly accounts?: MockedShell["access"]["accounts"]; readonly integrations?: MockedShell["access"]["integrations"]; readonly path?: string; readonly stopped?: readonly string[] };

const open = async (page: Page, { registry, accounts = [], integrations = {}, path = "/accounts", stopped = [] }: Start) => {
  await page.goto(path);
  await enroll(page, accounts, integrations);
  await set(page, { registry, stoppedBridges: stopped });
  await running(page);
  await expect(page.getByText("Starting OwnMCP", { exact: true })).toHaveCount(0);
  const dialog = page.getByRole("dialog");
  return {
    dialog,
    add: () => page.getByRole("button", { name: "Add account", exact: true }).first().click(),
    press: (name: string) => dialog.locator("[data-slot=dialog-footer]").getByRole("button", { name, exact: true }),
    site: (name: string) => dialog.getByRole("listitem").filter({ hasText: name }),
    row: (label: string) => page.locator("[data-location]").getByRole("listitem").filter({ has: page.getByText(label, { exact: true }) }),
    note: dialog.locator("[data-slot=dialog-footer]").getByRole("status"),
    starts: () => page.evaluate(() => window.ownmcpShell.signIns.starts),
  };
};

const connectStep = async (page: Page, registry: Registry) => {
  const shown = await open(page, { registry, accounts: [linkedinAccount], integrations: { linkedin } });
  await shown.add();
  await shown.site("X").getByRole("button").click();
  return shown;
};

const answer = async (page: Page, registry: Registry | null, integrations: MockedShell["access"]["integrations"] | null) => {
  await expect.poll(() => heldReplies(page)).toBe(1);
  await page.evaluate(
    ({ registry, integrations }) => {
      const shell = window.ownmcpShell;
      if (registry !== null) shell.registry = registry;
      if (integrations !== null) shell.access = { ...shell.access, integrations };
      shell.release("integration refresh");
    },
    { registry, integrations },
  );
};

const refreshes = (page: Page) => page.evaluate(() => window.ownmcpShell.requests.filter((tag) => tag === "integration refresh").length);

const newest = "Get the newest version at ownmcp.dev, or try again.";

const unusable = "Try again on another network. If this stays, get the newest version at ownmcp.dev.";

const failures = [
  { failure: "offline", title: "OwnMCP cannot get the list of sites", text: "Check your internet connection, then try again.", short: "No connection", main: "Try again" },
  { failure: "gone", title: "This OwnMCP may be too old to get its sites", text: newest, short: "This OwnMCP may be too old", main: "Copy link" },
  { failure: "newerRegistry", title: "This OwnMCP may be too old to get its sites", text: newest, short: "This OwnMCP may be too old", main: "Copy link" },
  { failure: "expired", title: "The list of sites is too old", text: "Check the date on this device, then try again. If the date is right, OwnMCP gets a new list by itself.", short: "The list of sites is too old", main: "Try again" },
  { failure: "clock", title: "The date or time on this device looks wrong", text: "Set the right date and time, then try again. If they are right already, this ends by itself within 14 days.", short: "The date or time on this device looks wrong", main: "Try again" },
  { failure: "storage", title: "OwnMCP cannot save the list of sites", text: "Make some space on this device, then try again. If this stays, quit OwnMCP and open it again.", short: "OwnMCP cannot save the list", main: "Try again" },
  { failure: "unanswered", title: "Getting the list of sites took too long", text: "Try again. If this stays, quit OwnMCP and open it again.", short: "The last check took too long", main: "Try again" },
  { failure: "refused", title: "OwnMCP got a list of sites it cannot use", text: unusable, short: "OwnMCP got a list it cannot use", main: "Try again" },
  { failure: "invalid", title: "OwnMCP got a list of sites it cannot use", text: unusable, short: "OwnMCP got a list it cannot use", main: "Try again" },
] as const;

for (const { failure, title, text, short, main } of failures) {
  test(`a check that ended with ${failure} says why at each place, and offers ${main}`, async ({ page }) => {
    const { dialog, add, press, site, note } = await open(page, { registry: { integrations: [], failure } });
    await add();
    await expect(dialog).toHaveAccessibleName("Add an account");
    await expect(dialog.getByRole("alert")).toHaveText(`${title}${text}`);
    await expect(dialog).toHaveAccessibleDescription(text);
    await expect(press(main)).toBeEnabled();
    await expect(dialog.getByRole("listitem")).toHaveCount(0);

    await enroll(page, [linkedinAccount], { linkedin });
    await set(page, { registry: told(absent.neither, failure) });
    await reread(page);
    await expect(site("LinkedIn")).toContainText("alex-morganConnected");
    await expect(site("X").getByRole("button")).toHaveText("XOpens a browser windowNot available");
    await expect(note).toHaveText(`${short}. New sites may be missing.`);
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    await expect(press(main)).toBeEnabled();

    await site("X").getByRole("button").click();
    await expect(dialog).toHaveAccessibleName("Sign-in to X did not start");
    await expect(dialog).toHaveAccessibleDescription(`OwnMCP cannot get X right now. ${text}`);
    await expect(press("Close")).toBeVisible();
    await expect(press(main)).toBeEnabled();
  });
}

for (const { name, entry, badge, title, text, button } of [
  { name: "needs a newer OwnMCP", entry: absent.needsUpdate, badge: "Needs update", title: "X needs a newer OwnMCP", text: "This device has OwnMCP 0.1.0. Get the newest version at ownmcp.dev.", button: "Copy link" },
  { name: "is switched off", entry: absent.switchedOff, badge: "Switched off", title: "X is switched off for now", text: "It comes back by itself with its next update.", button: "Check now" },
] as const) {
  for (const failure of [undefined, "offline"] as const) {
    test(`a site that ${name} stays in the list and says so${failure === undefined ? "" : ", also while the check fails"}`, async ({ page }) => {
      const { dialog, press, site, add } = await open(page, { registry: told(entry, failure), accounts: [linkedinAccount], integrations: { linkedin } });
      await add();
      await expect(site("LinkedIn")).toContainText("Connected");
      await expect(site("X").getByRole("button")).toHaveText(`XOpens a browser window${badge}`);
      expect(await site("X").getByText("Opens a browser window", { exact: true }).evaluate((words) => words.scrollWidth <= words.clientWidth)).toBe(true);
      await site("X").getByRole("button").click();
      await expect(dialog).toHaveAccessibleName("Connect X");
      await expect(dialog.getByRole("status").filter({ hasText: title })).toHaveText(`${title}${text}`);
      await expect(press(button)).toBeEnabled();
      await expect(press("Connect")).toHaveCount(0);
    });

    test(`an account whose site ${name} says so in its row and on its page${failure === undefined ? "" : ", also while the check fails"}`, async ({ page }) => {
      const { row } = await open(page, { registry: told(entry, failure), accounts: [linkedinAccount, xAccount], integrations: { linkedin } });
      await expect(row("@alexmorgan").locator("[data-slot=badge]")).toHaveText(badge);
      await expect(row("alex-morgan").locator("[data-slot=badge]")).toHaveText("Connected");
      await row("@alexmorgan").getByRole("link").click();
      const main = page.getByRole("main");
      await expect(main.getByRole("status").filter({ hasText: title })).toHaveText(`${title}${text}`);
      await expect(main.getByRole("button", { name: button, exact: true })).toBeEnabled();
      await expect(main.getByRole("switch")).toHaveCount(0);
    });
  }
}

test("a site that is neither switched off nor behind a failed check is not available, and Try again starts its sign-in alone", async ({ page }) => {
  const { dialog, press, site, add, starts } = await open(page, { registry: told(absent.neither), accounts: [linkedinAccount], integrations: { linkedin } });
  await add();
  await expect(site("X").getByRole("button")).toHaveText("XOpens a browser windowNot available");
  await site("X").getByRole("button").click();
  await expect(dialog).toHaveAccessibleDescription("OwnMCP cannot get X right now.");
  await expect(dialog).not.toContainText("switched off");
  await press("Try again").click();
  await expect(dialog).toHaveAccessibleName("Opening X");
  await expect.poll(starts).toEqual([{ integration: "x" }]);
  expect(await refreshes(page)).toBe(0);
});

test("an account whose site is neither switched off nor behind a failed check is not available", async ({ page }) => {
  const { row } = await open(page, { registry: told(absent.neither), accounts: [linkedinAccount, xAccount], integrations: { linkedin } });
  await expect(row("@alexmorgan").locator("[data-slot=badge]")).toHaveText("Not available");
  await row("@alexmorgan").getByRole("link").click();
  const main = page.getByRole("main");
  await expect(main.getByRole("status").filter({ hasText: "OwnMCP cannot get X right now" })).toBeVisible();
  await expect(main.getByRole("button", { name: "Try again", exact: true })).toBeEnabled();
  await expect(main).not.toContainText(/switched off/i);
});

test("a site that was switched off before this device ever had it stands in the list", async ({ page }) => {
  const { dialog, add, site } = await open(page, { registry: { integrations: [absent.switchedOff], checkedAt } });
  await add();
  await expect(dialog.getByRole("listitem")).toHaveCount(1);
  await expect(site("X").getByRole("button")).toHaveText("XOpens a browser windowSwitched off");
});

test("a new device waits for its list, and shows it without a press", async ({ page }) => {
  const { dialog, add } = await open(page, { registry: { integrations: [] } });
  await add();
  await expect(dialog).toHaveAccessibleDescription("Getting the list of sites. This can take a moment.");
  await expect(dialog.locator("[aria-busy=true]")).toBeVisible();
  await expect(dialog.getByRole("listitem")).toHaveCount(0);
  await expect(dialog.getByRole("button")).toHaveText([""]);
  await enroll(page, [], both);
  await set(page, { registry: told({ ...xEntry, version: "1.0.0" }) });
  await expect(dialog.getByRole("listitem")).toHaveText(["LinkedInOpens a browser window", "XOpens a browser window"]);
});

test("the Accounts page of a new device names its only site without a press", async ({ page }) => {
  await open(page, { registry: { integrations: [] } });
  await expect(page.getByText("Sign in to a site once to connect your account.")).toBeVisible();
  await enroll(page, [], { linkedin });
  await set(page, { registry: { integrations: [linkedinEntry], checkedAt } });
  await expect(page.getByText("Sign in to LinkedIn once to connect your account.")).toBeVisible();
});

test("an account waits for its site, and its page opens without a press", async ({ page }) => {
  const { row } = await open(page, { registry: { integrations: [xEntry] }, accounts: [xAccount] });
  await expect(row("@alexmorgan").locator("[data-slot=badge]")).toHaveText("Getting ready");
  await row("@alexmorgan").getByRole("link").click();
  const main = page.getByRole("main");
  await expect(main.getByRole("status").filter({ hasText: "Getting X ready" })).toHaveText("Getting X readyThis can take a moment.");
  await enroll(page, [xAccount], both);
  await set(page, { registry: told({ ...xEntry, version: "1.0.0" }) });
  await expect(main.getByRole("switch", { name: "Assistants and apps can use this account" })).toBeVisible();
});

test("Try again shows that it checks, and leads to Connect once the network is back", async ({ page }) => {
  const { dialog, add, press, note } = await open(page, { registry: { integrations: [], failure: "offline" } });
  await add();
  await expect(note).toHaveText("");
  await set(page, { holding: ["integration refresh"] });
  await press("Try again").click();
  await expect(note).toHaveText("Checking now");
  await expect(press("Try again")).toBeDisabled();
  await expect(press("Try again")).toBeFocused();
  await answer(page, null, null);
  await expect(note).toHaveText(/^Tried again at \d\d:\d\d$/);
  await expect(press("Try again")).toBeEnabled();

  await set(page, { holding: ["integration refresh"] });
  await press("Try again").click();
  await answer(page, told({ ...xEntry, version: "1.0.0" }), both);
  await expect(dialog.getByRole("listitem")).toHaveText(["LinkedInOpens a browser window", "XOpens a browser window"]);
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(dialog.getByRole("listitem").first().getByRole("button")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveAccessibleName("Connect LinkedIn");
  expect(await refreshes(page)).toBe(2);
});

test("another failure after Try again replaces the first one", async ({ page }) => {
  const { dialog, add, press, note } = await open(page, { registry: { integrations: [], failure: "offline" } });
  await add();
  await set(page, { holding: ["integration refresh"] });
  await press("Try again").click();
  await answer(page, { integrations: [], failure: "clock" }, null);
  await expect(dialog.getByRole("alert")).toContainText("The date or time on this device looks wrong");
  await expect(note).toHaveText("");
});

test("a sign-in that found no site says when it tried again, and goes on once the site is there", async ({ page }) => {
  const { dialog, press, note, starts, add } = await open(page, { registry: told({ ...xEntry, version: "1.0.0" }), integrations: both });
  await add();
  await dialog.getByRole("button", { name: /^X/ }).click();
  await set(page, { signInRefusal: { refused: { _tag: "IntegrationUnavailable", reason: "not_loaded" } }, registry: told(absent.neither, "offline") });
  await enroll(page, [], { linkedin });
  await press("Connect").click();
  await expect(dialog).toHaveAccessibleName("Sign-in to X did not start");
  await expect(dialog).toHaveAccessibleDescription("OwnMCP cannot get X right now. Check your internet connection, then try again.");
  await expect(note).toHaveText("");
  await press("Try again").click();
  await expect(note).toHaveText(/^Tried again at \d\d:\d\d$/);
  await expect(dialog).toHaveAccessibleName("Sign-in to X did not start");
  await expect.poll(() => dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  await set(page, { signInRefusal: null });
  await press("Try again").click();
  await expect(dialog).toHaveAccessibleName("Opening X");
  await expect.poll(starts).toEqual([{ integration: "x" }, { integration: "x" }, { integration: "x" }]);
  expect(await refreshes(page)).toBe(0);
});

test("Check now tells that a site is still off, and shows Connect once it is back", async ({ page }) => {
  const { dialog, press, note, starts } = await connectStep(page, told(absent.switchedOff));
  await set(page, { holding: ["integration refresh"] });
  await press("Check now").click();
  await expect(note).toHaveText("Checking now");
  await answer(page, null, null);
  await expect(note).toHaveText(/^Checked at \d\d:\d\d, still off$/);
  await set(page, { holding: ["integration refresh"] });
  await press("Check now").click();
  await answer(page, told({ ...xEntry, version: "1.0.0" }), both);
  await expect(press("Connect")).toBeFocused();
  await expect(dialog).not.toContainText("switched off");
  expect(await starts()).toEqual([]);
});

test("the page of an account shows that it checks, and gets its switch back", async ({ page }) => {
  await open(page, { registry: told(absent.neither, "offline"), accounts: [xAccount], path: "/accounts/alexmorgan" });
  const main = page.getByRole("main");
  const line = main.getByRole("status").filter({ hasText: "OwnMCP cannot get X right now" });
  await set(page, { holding: ["integration refresh"] });
  await main.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(line).toContainText("Check your internet connection, then try again. Checking now");
  await answer(page, null, null);
  await expect(line).toContainText(/Tried again at \d\d:\d\d$/);
  await set(page, { holding: ["integration refresh"] });
  await main.getByRole("button", { name: "Try again", exact: true }).click();
  await answer(page, told({ ...xEntry, version: "1.0.0" }), both);
  await expect(main.getByRole("switch", { name: "Assistants and apps can use this account" })).toBeVisible();
});

test("a disconnected account keeps its state while its site is switched off", async ({ page }) => {
  const { row } = await open(page, { registry: told(absent.switchedOff), accounts: [{ ...xAccount, state: "disconnected" }], integrations: { linkedin } });
  await expect(row("@alexmorgan").locator("[data-slot=badge]")).toHaveText("Disconnected");
});

test.describe("a site whose part in OwnMCP is switched off", () => {
  const whatsapp = { ...sites.whatsapp, auth: "steps" } as const;
  const title = "WhatsApp is switched off for now";
  const text = "It comes back with an update of OwnMCP.";
  const held = account("whatsapp-1", "+1 415 555 0132", "whatsapp", "active");

  const toldOff = (page: Page, accounts: MockedShell["access"]["accounts"]) => open(page, { registry: { integrations: [], checkedAt }, accounts, integrations: { linkedin, whatsapp }, stopped: ["whatsapp"] });

  const becomes = (page: Page, kind: "ready" | "none") => page.evaluate((kind) => window.ownmcpShell.updates({ installed: "0.1.0", overdue: null, update: kind === "ready" ? { kind, version: "0.1.1", unreached: false } : { kind } }), kind);

  test("says so before a sign-in starts, and is there again after a check", async ({ page }) => {
    const { dialog, press, site, add, starts } = await toldOff(page, [linkedinAccount]);
    await add();
    await expect(site("WhatsApp").getByRole("button")).toHaveText("WhatsAppSign in from this windowSwitched off");
    await site("WhatsApp").getByRole("button").click();
    await expect(dialog).toHaveAccessibleName("Connect WhatsApp");
    await expect(dialog.getByRole("status").filter({ hasText: title })).toHaveText(`${title}${text}`);
    await expect(press("Update OwnMCP")).toHaveCount(0);
    expect(await starts()).toEqual([]);
    await press("Check again").click();
    await expect(dialog.getByRole("status").filter({ hasText: "still off" })).toBeVisible();
    await set(page, { stoppedBridges: [] });
    await press("Check again").click();
    await expect(press("Check again")).toHaveCount(0);
    await expect(press("Connect")).toBeEnabled();
  });

  test("offers the update once it is ready, and installs it", async ({ page }) => {
    const { dialog, press, site, add } = await toldOff(page, [linkedinAccount]);
    await becomes(page, "ready");
    await add();
    await site("WhatsApp").getByRole("button").click();
    await press("Update OwnMCP").click();
    await expect(press("Update OwnMCP")).toBeDisabled();
    await becomes(page, "none");
    await expect(press("Update OwnMCP")).toHaveCount(0);
    await expect(dialog).toHaveAccessibleName("Connect WhatsApp");
  });

  test("says so at its account", async ({ page }) => {
    const { row } = await toldOff(page, [held]);
    await becomes(page, "ready");
    await expect(row("+1 415 555 0132").locator("[data-slot=badge]")).toHaveText("Switched off");
    await row("+1 415 555 0132").getByRole("link").click();
    const main = page.getByRole("main");
    await expect(main.getByRole("status").filter({ hasText: title })).toHaveText(`${title}${text}`);
    await expect(main.getByRole("button", { name: "Check again", exact: true })).toBeEnabled();
    await main.getByRole("button", { name: "Update OwnMCP", exact: true }).click();
    await expect(main.getByRole("button", { name: "Update OwnMCP", exact: true })).toBeDisabled();
  });

  test("keeps its words in whole lines at its account in a narrow window", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 760 });
    const { row } = await toldOff(page, [held]);
    await becomes(page, "ready");
    await row("+1 415 555 0132").getByRole("link").click();
    const main = page.getByRole("main");
    await expect(main.getByRole("button", { name: "Update OwnMCP", exact: true })).toBeInViewport({ ratio: 1 });
    const line = await main.getByText(title, { exact: true }).evaluate((words) => words.getBoundingClientRect().height / Number.parseFloat(getComputedStyle(words).lineHeight));
    expect(line).toBe(1);
  });

  test("keeps its buttons beside its words at its account after a check", async ({ page }) => {
    await page.setViewportSize({ width: 640, height: 760 });
    const { row } = await toldOff(page, [held]);
    await becomes(page, "ready");
    await row("+1 415 555 0132").getByRole("link").click();
    const main = page.getByRole("main");
    await main.getByRole("button", { name: "Check again", exact: true }).click();
    const words = main.getByRole("status").filter({ hasText: /still off$/u });
    await expect(words).toHaveCount(1);
    const [told, button] = await Promise.all([words, main.getByRole("button", { name: "Update OwnMCP", exact: true })].map((part) => part.boundingBox()));
    if (!told || !button) throw new Error("The account shows no words or no button.");
    expect(button.x).toBeGreaterThanOrEqual(told.x + told.width);
  });
});

test("a list without a site says so and can be checked", async ({ page }) => {
  const { dialog, add, press } = await open(page, { registry: { integrations: [], checkedAt } });
  await add();
  await expect(dialog.getByRole("status").filter({ hasText: "There are no sites" })).toHaveText("There are no sites to connect right nowNew sites appear here by themselves.");
  await set(page, { holding: ["integration refresh"] });
  await press("Check now").click();
  await answer(page, told({ ...xEntry, version: "1.0.0" }), both);
  await expect(dialog.getByRole("listitem")).toHaveCount(2);
});

for (const [works, label, note] of [
  [true, "Copied", "Paste the link in your browser."],
  [false, "Copy link", "Copying did not work. Type ownmcp.dev in your browser."],
] as const) {
  test(`Copy link ${works ? "copies the address of the newest version" : "says how to go on when copying fails"}`, async ({ page }) => {
    const { press, note: line } = await connectStep(page, told(absent.needsUpdate));
    await clipboard(page, works);
    await press("Copy link").click();
    await expect(line).toHaveText(note);
    await expect(press(label)).toBeVisible();
    expect(await copiedTexts(page)).toEqual(works ? ["https://ownmcp.dev"] : []);
  });
}

test.describe("Settings", () => {
  test.use({ timezoneId: "UTC" });

  const at = async (page: Page, registry: Registry | null) => {
    await page.clock.setFixedTime(new Date("2026-12-28T15:00:00.000Z"));
    await open(page, { registry, path: "/settings" });
    await expect(page.getByText("OwnMCP 0.1.0", { exact: true })).toBeVisible();
    const row = page.locator("[data-location] div").filter({ has: page.getByText("Integrations", { exact: true }) }).last().locator("..");
    return { row, line: row.getByRole("status"), button: row.getByRole("button") };
  };

  for (const { name, registry, line, button } of [
    { name: "a check that worked", registry: { integrations: [], checkedAt }, line: "Checked today at 14:10", button: "Check now" },
    { name: "a check that failed", registry: { integrations: [], checkedAt: "2026-12-27T18:20:00.000Z", failure: "offline" }, line: "No connection, last checked yesterday at 18:20", button: "Try again" },
    { name: "an older check", registry: { integrations: [], checkedAt: "2026-12-03T18:20:00.000Z", failure: "expired" }, line: "The list of sites is too old, last checked on 3 December at 18:20", button: "Try again" },
    { name: "no check that worked", registry: { integrations: [], failure: "storage" }, line: "OwnMCP cannot save the list, no check has worked yet", button: "Try again" },
    { name: "an OwnMCP that is too old", registry: { integrations: [], failure: "gone" }, line: "This OwnMCP may be too old, get the newest version at ownmcp.dev", button: "Copy link" },
  ] as const) {
    test(`tells of ${name}`, async ({ page }) => {
      const shown = await at(page, registry);
      await expect(shown.line).toHaveText(line);
      await expect(shown.button).toHaveText(button);
    });
  }

  test("shows that it checks, then the new time", async ({ page }) => {
    const { line, button } = await at(page, { integrations: [], failure: "offline" });
    await set(page, { holding: ["integration refresh"] });
    await button.click();
    await expect(line).toHaveText("Checking now");
    await expect(button).toHaveText("Check now");
    await expect(button).toBeDisabled();
    await expect(button).toBeFocused();
    await answer(page, { integrations: [], checkedAt: "2026-12-28T15:00:00.000Z" }, null);
    await expect(line).toHaveText("Checked today at 15:00");
    await expect(button).toBeEnabled();
  });

  for (const { name, newerVersions, text } of [
    { name: "one new version", newerVersions: { x: "1.2.0" }, text: "X 1.2.0 is ready" },
    { name: "two new versions", newerVersions: { linkedin: "1.0.1", x: "1.2.0" }, text: "LinkedIn 1.0.1 and X 1.2.0 are ready" },
    { name: "three new versions", newerVersions: { linkedin: "1.0.1", x: "1.2.0", y: "2.0.0" }, text: "3 new versions are ready" },
  ] as const) {
    test(`names ${name}, and Update installs what waits`, async ({ page }) => {
      const { line, button } = await at(page, { integrations: [], checkedAt });
      await set(page, { newerVersions });
      await enroll(page, [], { ...both, y: { ...both.x, label: "Y" } });
      await reread(page);
      await expect(line).toHaveText(text);
      await set(page, { holding: ["integration refresh"] });
      await button.click();
      await expect(line).toHaveText("Installing now");
      await expect(button).toHaveText("Update");
      await expect(button).toBeDisabled();
      await expect(button).toBeFocused();
      await set(page, { newerVersions: {} });
      await answer(page, null, null);
      await expect(line).toHaveText("Checked today at 14:10");
      await expect(button).toHaveText("Check now");
    });
  }

  test("says why Update did not install what waits, and keeps the button", async ({ page }) => {
    const { line, button } = await at(page, { integrations: [], checkedAt });
    await set(page, { newerVersions: { x: "1.2.0" } });
    await enroll(page, [], both);
    await reread(page);
    await set(page, { holding: ["integration refresh"] });
    await button.click();
    await answer(page, { integrations: [], checkedAt, failure: "storage" }, null);
    await expect(line).toHaveText("X 1.2.0 is ready. OwnMCP cannot save the list.");
    await expect(button).toHaveText("Update");
    await expect(button).toBeEnabled();
  });

  test("keeps a version waiting while Update automatically is off, and installs it at once when it is on again", async ({ page }) => {
    const { line } = await at(page, { integrations: [], checkedAt });
    const updates = page.getByRole("switch", { name: "Update automatically" });
    await updates.click();
    await expect(updates).not.toBeChecked();
    await expect(updates).toBeEnabled();
    await set(page, { newerVersions: { x: "1.2.0" } });
    await enroll(page, [], both);
    await reread(page);
    await expect(line).toHaveText("X 1.2.0 is ready");
    await set(page, { holding: ["integration refresh"] });
    await updates.click();
    await expect(updates).toBeChecked();
    await expect(line).toHaveText("Installing now");
    await set(page, { newerVersions: {} });
    await answer(page, null, null);
    await expect(line).toHaveText("Checked today at 14:10");
  });

  for (const { name, ended, text, button } of [
    { name: "worked", ended: { integrations: [], checkedAt }, text: "Checked today at 14:10", button: "Check now" },
    { name: "failed", ended: { integrations: [], failure: "offline" }, text: "No connection, no check has worked yet", button: "Try again" },
  ] as const) {
    test(`tells how the first check ended when it ${name} after the window opened`, async ({ page }) => {
      const shown = await at(page, { integrations: [] });
      await expect(shown.line).toHaveText("Checking now");
      await expect(shown.button).toBeDisabled();
      await set(page, { registry: ended });
      await expect(shown.line).toHaveText(text);
      await expect(shown.button).toHaveText(button);
      await expect(shown.button).toBeEnabled();
    });
  }

  test("asks a stopped engine nothing, and tells how the check ended once the engine runs again", async ({ page }) => {
    await page.clock.install();
    await open(page, { registry: { integrations: [] }, path: "/settings" });
    const line = page.getByRole("status").filter({ hasText: /^(?:Checking now|Checked )/u });
    await expect(line).toHaveText("Checking now");
    await enter(page, "stopped");
    await page.clock.runFor(1_500);
    const asked = await page.evaluate(() => window.ownmcpShell.refused());
    await page.clock.runFor(10_000);
    expect(await page.evaluate(() => window.ownmcpShell.refused())).toBe(asked);
    await set(page, { registry: { integrations: [], checkedAt } });
    await running(page);
    await expect(line).toContainText("Checked ");
  });

  test("leaves the row out in a version without a list", async ({ page }) => {
    await at(page, null);
    await settle(page);
    await expect(page.getByText("Integrations", { exact: true })).toHaveCount(0);
  });
});
