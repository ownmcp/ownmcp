import type { Locator, Page } from "@playwright/test";
import type { AccountState } from "@ownmcp.dev/contracts/grant";
import { account, enroll, enter, heldReplies, lists, release, reread, set, sites } from "./accounts.ts";
import { centreOf, expect, expectUncovered, holdMotion, holds, lowWindows, placeOf, resize, running, settle, test } from "./fixture.ts";
import type { MockedShell } from "./ipc.ts";

const alex = (state: AccountState) => account("linkedin-1", "alex-morgan", "linkedin", state);

const sam = (state: AccountState) => account("linkedin-2", "sam-lee", "linkedin", state);

const phone = (state: AccountState) => account("whatsapp-1", "+1 415 555 0132", "whatsapp", state);

const oneSite = { linkedin: sites.linkedin };

type Integrations = MockedShell["access"]["integrations"];

type Move = Parameters<MockedShell["moveSignIn"]>[0];

const move = (page: Page, state: Move, attempt?: string) => page.evaluate(({ state, attempt }) => window.ownmcpShell.moveSignIn(state, attempt), { state, attempt });

const moveOnceFollowed = async (page: Page, state: Move) => {
  await expect.poll(() => page.evaluate(() => window.ownmcpShell.followedAttempts())).toHaveLength(1);
  await move(page, state);
};

const calls = (page: Page) => page.evaluate(() => window.ownmcpShell.signIns);

const startedElsewhere = (page: Page, target: { readonly integration: string; readonly account?: string }) => page.evaluate((target) => window.ownmcpShell.signInStartsElsewhere(target), target);

const view = (page: Page) => {
  const rows = page.locator("[data-location]").getByRole("listitem");
  const dialog = page.getByRole("dialog");
  const row = (label: string) => rows.filter({ has: page.getByText(label, { exact: true }) });
  const press = (name: string) => dialog.locator("[data-slot=dialog-footer]").getByRole("button", { name, exact: true });
  return {
    rows,
    row,
    dialog,
    press,
    add: page.locator("header").getByRole("button", { name: "Add integration", exact: true }),
    first: page.locator("[data-location]").getByRole("button", { name: "Add integration", exact: true }),
    badge: (label: string) => row(label).locator("[data-slot=badge]"),
    step: (label: string) => row(label).locator("[data-part=step]").getByRole("button"),
    heading: page.getByRole("heading", { level: 1 }),
  };
};

const open = async (page: Page, accounts: MockedShell["access"]["accounts"], integrations: Integrations = sites, path = "/accounts") => {
  await page.goto(path);
  await enroll(page, accounts, integrations);
  await running(page);
  await expect(page.getByText("Starting OwnMCP", { exact: true })).toHaveCount(0);
  return view(page);
};

const connecting = async (page: Page) => {
  const shown = await open(page, [], oneSite);
  await shown.first.click();
  await shown.press("Connect").click();
  await expect.poll(async () => (await calls(page)).starts).toHaveLength(1);
  await expect(shown.dialog).toHaveAccessibleName("Opening LinkedIn");
  return shown;
};

const repairing = async (page: Page, state: AccountState = "signedOut") => {
  const shown = await open(page, [alex(state)]);
  await shown.step("alex-morgan").click();
  await shown.press("Sign in").click();
  await expect.poll(async () => (await calls(page)).starts).toHaveLength(1);
  await expect(shown.dialog).toHaveAccessibleName("Opening LinkedIn");
  return shown;
};

const visit = async (page: Page, name: string) => {
  await page.getByRole("navigation", { name: "Sections" }).getByRole("link", { name, exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name, exact: true })).toBeVisible();
};

const waitingToClose = { state: "waiting", finish: "close_window" } as const;

const closesItself = { state: "waiting", finish: "automatic" } as const;

const closedEarly = { state: "cancelled", by: "window" } as const;

const early = "The browser window closed before you were signed in.";

const connected = (selector: string) => ({ state: "connected", account: selector }) as const;

test.describe("the dialog of a sign-in", () => {
  const phases = [
    ["opens its window", { state: "opening" }, "Opening LinkedIn", "A browser window opens in a moment.", "Opening", ["Cancel", ""]],
    ["waits for a running action", { state: "opening", wait: "running_action" }, "Opening LinkedIn", "An action is still running on this account. The browser window opens once it has finished.", "Opening", ["Cancel", ""]],
    ["has a window that the person closes", waitingToClose, "Finish signing in to LinkedIn", "Sign in to LinkedIn in the browser window. Close that window once you are signed in.", "Sign in", ["Cancel", "Show the window", ""]],
    ["has a window that closes itself", closesItself, "Finish signing in to LinkedIn", "Sign in to LinkedIn in the browser window. It closes by itself once you are signed in. If it stays open, close it.", "Sign in", ["Cancel", "Show the window", ""]],
    ["is checked", { state: "checking" }, "Checking your sign-in", "This can take up to a minute.", "Checking", ["Cancel", ""]],
  ] as const;

  for (const [name, state, title, text, step, buttons] of phases) {
    test(`that ${name} has its sentence, its step and its buttons`, async ({ page }) => {
      const { first, press, dialog } = await open(page, [], oneSite);
      await set(page, { signInOpens: state });
      await first.click();
      await expect(dialog).toHaveAccessibleName("Connect LinkedIn");
      await expect(dialog).toHaveAccessibleDescription("A browser window opens. Sign in to LinkedIn there as you usually do.");
      await press("Connect").click();
      await expect(dialog).toHaveAccessibleName(title);
      await expect(dialog).toHaveAccessibleDescription(text);
      await expect(dialog.locator("[aria-current=step]")).toHaveText(step);
      await expect(dialog.getByRole("button")).toHaveText([...buttons]);
    });
  }

  test("changes its sentence when the engine stops looking and the person has to close the window", async ({ page }) => {
    const { dialog } = await connecting(page);
    await move(page, closesItself);
    await expect(dialog).toContainText("It closes by itself once you are signed in.");
    await move(page, waitingToClose);
    await expect(dialog).toContainText("Close that window once you are signed in.");
    await expect(dialog).not.toContainText("by itself");
  });

  test("shows the window of the attempt on the screen when the person asks for it", async ({ page }) => {
    const other = await open(page, [phone("signedOut")]);
    const elsewhere = await startedElsewhere(page, { integration: "whatsapp", account: "whatsapp-1" });
    await other.add.click();
    await other.dialog.getByRole("button", { name: /^LinkedIn/ }).click();
    await other.press("Connect").click();
    await expect.poll(async () => (await calls(page)).starts).toHaveLength(1);
    await expect(other.press("Show the window")).toHaveCount(0);
    await move(page, waitingToClose);
    await other.press("Show the window").click();
    await expect.poll(async () => (await calls(page)).presents.length).toBe(1);
    expect((await calls(page)).presents).not.toContain(elsewhere);
    await move(page, { state: "checking" });
    await expect(other.press("Show the window")).toHaveCount(0);
  });

  test("names the account of a repair before it starts, and starts nothing by itself", async ({ page }) => {
    const { step, dialog, press } = await open(page, [alex("signedOut")]);
    await step("alex-morgan").click();
    await expect(dialog).toHaveAccessibleName("Sign in to LinkedIn again");
    await expect(dialog).toHaveAccessibleDescription("A browser window opens. Sign in there with your account alex-morgan.");
    await reread(page);
    await settle(page);
    expect((await calls(page)).starts).toEqual([]);
    await press("Sign in").click();
    await expect.poll(async () => (await calls(page)).starts).toEqual([{ integration: "linkedin", account: "linkedin-1" }]);
  });

  for (const [name, start] of [
    ["a double click", (button: Locator) => button.dblclick()],
    ["two presses before the page draws again", (button: Locator) => button.evaluate((element: HTMLButtonElement) => [element.click(), element.click()])],
  ] as const) {
    test(`starts one sign-in after ${name}, and cancels none`, async ({ page }) => {
      const { first, press, dialog } = await open(page, [], oneSite);
      await first.click();
      await start(press("Connect"));
      await expect.poll(async () => (await calls(page)).starts).toHaveLength(1);
      await expect(dialog).toHaveAccessibleName("Opening LinkedIn");
      await move(page, waitingToClose);
      await expect(dialog).toHaveAccessibleName("Finish signing in to LinkedIn");
      expect(await calls(page)).toEqual({ starts: [{ integration: "linkedin" }], presents: [], cancels: [], replies: [] });
    });
  }

  const holdEnter = async (page: Page) => {
    for (let press = 0; press < 16; press++) await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    await settle(page);
  };

  test("opens by a held Enter on a row without a press of its own button, and starts one sign-in by a held Enter there", async ({ page }) => {
    const { step, press, dialog } = await open(page, [alex("signedOut")]);
    await step("alex-morgan").focus();
    await holdEnter(page);
    await expect(dialog).toHaveAccessibleName("Sign in to LinkedIn again");
    expect((await calls(page)).starts).toEqual([]);
    await press("Sign in").focus();
    await holdEnter(page);
    await expect(dialog).toHaveAccessibleName("Opening LinkedIn");
    expect(await calls(page)).toEqual({ starts: [{ integration: "linkedin", account: "linkedin-1" }], presents: [], cancels: [], replies: [] });
  });

  test("tries again once by a held Enter, also when each try fails at once", async ({ page }) => {
    const { press, dialog, step } = await repairing(page);
    await move(page, closedEarly);
    await set(page, { signInRefusal: { refused: { _tag: "BrowserMissing", reason: "absent" } } });
    await press("Try again").focus();
    await holdEnter(page);
    await expect(dialog).toContainText("OwnMCP needs Google Chrome");
    await expect.poll(async () => (await calls(page)).starts).toHaveLength(2);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(step("alex-morgan")).toHaveText("Sign in again");
  });

  test("asks for the window once at a time, and again after the answer", async ({ page }) => {
    const { press } = await repairing(page);
    await move(page, waitingToClose);
    await expect(press("Show the window")).toBeVisible();
    await set(page, { holding: ["account connect"] });
    await press("Show the window").focus();
    for (let times = 0; times < 5; times++) await page.keyboard.press("Enter");
    await expect.poll(async () => (await calls(page)).presents).toHaveLength(1);
    await settle(page);
    expect((await calls(page)).presents).toHaveLength(1);
    await release(page);
    await settle(page);
    await press("Show the window").click();
    await expect.poll(async () => (await calls(page)).presents).toHaveLength(2);
  });

  test("opens once and stays after a double click on the button of a row", async ({ page }) => {
    const { step, dialog } = await open(page, [alex("signedOut")]);
    await step("alex-morgan").dblclick();
    await settle(page);
    await expect(dialog).toHaveAccessibleName("Sign in to LinkedIn again");
    expect((await calls(page)).starts).toEqual([]);
  });

  test("asks for the front right before each request for a window, on the open pipe that carries it, and never for another request", async ({ page }) => {
    const { step, press, dialog } = await open(page, [alex("signedOut")]);
    const order = async () => (await page.evaluate(() => window.ownmcpShell.order)).map((entry) => entry.replace(/pipe \d+$/, "pipe")).filter((entry) => !entry.startsWith("follow"));
    const pipes = async (kind: string) => {
      const entries = await page.evaluate(() => window.ownmcpShell.order);
      return entries.flatMap((entry, index) => (entry.startsWith(kind) ? [[entries[index - 1]?.match(/\d+$/)?.[0], entry.match(/\d+$/)?.[0]]] : []));
    };
    await step("alex-morgan").click();
    await settle(page);
    expect(await order()).toEqual([]);
    await press("Sign in").click();
    await expect.poll(order).toEqual(["front with pipe", "start on pipe"]);
    await move(page, waitingToClose);
    await press("Show the window").click();
    await expect.poll(order).toEqual(["front with pipe", "start on pipe", "front with pipe", "present on pipe"]);
    await move(page, closedEarly);
    await press("Try again").click();
    await expect.poll(order).toEqual(["front with pipe", "start on pipe", "front with pipe", "present on pipe", "front with pipe", "start on pipe"]);
    await press("Cancel").click();
    await expect(dialog).toHaveCount(0);
    expect((await order()).slice(6)).toEqual(["cancel on pipe"]);
    for (const [front, sent] of [...(await pipes("start")), ...(await pipes("present"))]) expect(front).toBe(sent);
  });

  test("waits for the engine before a sign-in can start", async ({ page }) => {
    const { step, press } = await open(page, [alex("signedOut")]);
    await step("alex-morgan").click();
    await enter(page, "restarting");
    await expect(press("Sign in")).toBeDisabled();
    await running(page);
    await expect(press("Sign in")).toBeEnabled();
  });
});

test.describe("a site that asks for a pause while its window is open", () => {
  test.use({ timezoneId: "UTC" });

  const pausedUntil = (until: string, untilOrigin: "provider" | "core" = "provider") => ({ ...waitingToClose, cooldown: { until, untilOrigin } });

  const signingInAt = async (page: Page, time: string) => {
    await page.clock.install({ time: new Date(time) });
    const { dialog } = await connecting(page);
    await set(page, { followsWithin: 25_000 });
    return dialog;
  };

  const keepsOpen = async (dialog: Locator, text: string) => {
    await expect(dialog).toHaveAccessibleDescription(text);
    await expect(dialog).toHaveAccessibleName("Keep the browser window open");
  };

  const canClose = async (dialog: Locator) => {
    await expect(dialog).toHaveAccessibleDescription("You can close the browser window now if you are signed in to LinkedIn there. OwnMCP then checks your sign-in.");
    await expect(dialog).toHaveAccessibleName("Finish signing in to LinkedIn");
  };

  const until = (time: string) => `LinkedIn asked OwnMCP to slow down until ${time}. Leave the browser window open until then. If you close it earlier, this sign-in ends.`;

  test("has the time of its end in the dialog, which asks the person to keep the window open", async ({ page }) => {
    const dialog = await signingInAt(page, "2026-12-03T14:00:00.000Z");
    await move(page, closesItself);
    await expect(dialog).toContainText("It closes by itself");
    await moveOnceFollowed(page, pausedUntil("2026-12-03T14:09:20.000Z"));
    await keepsOpen(dialog, until("14:10"));
    await expect(dialog.getByRole("button")).toHaveText(["Cancel", "Show the window", ""]);
  });

  test("has the day beside the time when the pause ends after midnight", async ({ page }) => {
    const dialog = await signingInAt(page, "2026-12-03T23:50:00.000Z");
    await move(page, pausedUntil("2026-12-04T00:20:00.000Z"));
    await keepsOpen(dialog, until("00:20 on 4 Dec"));
  });

  test("lets the person close the window once the time is over, before the engine answers again and after it", async ({ page }) => {
    const dialog = await signingInAt(page, "2026-12-03T14:00:00.000Z");
    await set(page, { followsWithin: 3_600_000 });
    const paused = pausedUntil("2026-12-03T14:09:20.000Z");
    await move(page, paused);
    await keepsOpen(dialog, until("14:10"));
    await page.clock.runFor("09:00");
    await keepsOpen(dialog, until("14:10"));
    await page.clock.runFor("01:00");
    await canClose(dialog);
    const follows = () => page.evaluate(() => window.ownmcpShell.requests.filter((tag) => tag === "account connect").length);
    const before = await follows();
    await move(page, paused);
    await expect.poll(follows).toBeGreaterThan(before);
    await settle(page);
    await canClose(dialog);
  });

  test("lets the person close the window as soon as a computer wakes up after the end of the pause", async ({ page }) => {
    const dialog = await signingInAt(page, "2026-12-03T14:00:00.000Z");
    await set(page, { followsWithin: 36_000_000 });
    await move(page, pausedUntil("2026-12-03T15:00:00.000Z"));
    await keepsOpen(dialog, until("15:00"));
    await page.clock.setSystemTime(new Date("2026-12-03T16:00:00.000Z"));
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await canClose(dialog);
  });

  test("has a new time in the dialog when a later answer has a longer pause", async ({ page }) => {
    const dialog = await signingInAt(page, "2026-12-03T14:00:00.000Z");
    await move(page, pausedUntil("2026-12-03T14:10:00.000Z"));
    await keepsOpen(dialog, until("14:10"));
    await moveOnceFollowed(page, pausedUntil("2026-12-03T14:30:00.000Z"));
    await keepsOpen(dialog, until("14:30"));
    await page.clock.runFor("15:00");
    await keepsOpen(dialog, until("14:30"));
    await page.clock.runFor("16:00");
    await canClose(dialog);
  });

  test("is not said to have named a time that OwnMCP chose", async ({ page }) => {
    const dialog = await signingInAt(page, "2026-12-03T14:00:00.000Z");
    await move(page, pausedUntil("2026-12-03T15:00:00.000Z", "core"));
    await keepsOpen(dialog, "LinkedIn asked OwnMCP to slow down. Leave the browser window open until 15:00. If you close it earlier, this sign-in ends.");
  });
});

test.describe("a hidden sign-in", () => {
  for (const [name, leave] of [
    ["Escape", (page: Page) => page.keyboard.press("Escape")],
    ["the cross", (page: Page) => page.getByRole("button", { name: "Close", exact: true }).click()],
    ["a click beside the dialog", (page: Page) => page.mouse.click(20, 400)],
  ] as const) {
    test(`goes on after ${name}, its row says so, and Continue shows the same attempt`, async ({ page }) => {
      const { dialog, badge, step, press } = await repairing(page);
      await move(page, waitingToClose);
      await expect(press("Show the window")).toBeVisible();
      await leave(page);
      await expect(dialog).toHaveCount(0);
      await expect(badge("alex-morgan")).toHaveText("Signing in");
      await expect(step("alex-morgan")).toHaveText("Continue");
      await step("alex-morgan").click();
      await expect(dialog).toHaveAccessibleName("Finish signing in to LinkedIn");
      expect(await calls(page)).toEqual({ starts: [{ integration: "linkedin", account: "linkedin-1" }], presents: [], cancels: [], replies: [] });
    });
  }

  test("of a repair says that no assistant reaches the site, and one of a new account has a row of its own", async ({ page }) => {
    const { row, rows } = await open(page, [alex("signedOut")]);
    await startedElsewhere(page, { integration: "linkedin", account: "linkedin-1" });
    await startedElsewhere(page, { integration: "whatsapp" });
    await reread(page);
    await expect(rows).toHaveCount(2);
    await expect(row("alex-morgan")).toContainText("Assistants and apps cannot reach LinkedIn until the sign-in is done.");
    await expect(row("New account")).toContainText("WhatsApp");
    await expect(row("New account")).toContainText("Signing in");
    await expect(row("New account")).not.toContainText("cannot reach");
  });

  test("is back with the same attempt after another page", async ({ page }) => {
    const { step, badge, press } = await repairing(page);
    await move(page, waitingToClose);
    await page.keyboard.press("Escape");
    await visit(page, "Settings");
    await visit(page, "Integrations");
    await expect(badge("alex-morgan")).toHaveText("Signing in");
    await step("alex-morgan").click();
    await press("Show the window").click();
    const attempts = await page.evaluate(() => window.ownmcpShell.runningAttempts());
    await expect.poll(async () => (await calls(page)).presents).toEqual(attempts);
    expect((await calls(page)).starts).toHaveLength(1);
  });

  test("is back with the same attempt after a reload of the window", async ({ page }) => {
    await page.goto("/accounts");
    await enroll(page, [alex("signedOut")]);
    const attempt = await startedElsewhere(page, { integration: "linkedin", account: "linkedin-1" });
    await move(page, waitingToClose);
    await running(page);
    const { badge, step, press, dialog } = view(page);
    await expect(badge("alex-morgan")).toHaveText("Signing in");
    await step("alex-morgan").click();
    await expect(dialog).toHaveAccessibleName("Finish signing in to LinkedIn");
    await press("Show the window").click();
    await expect.poll(async () => (await calls(page)).presents).toEqual([attempt]);
    expect((await calls(page)).starts).toEqual([]);
  });

  test("that fails while another page is open has its sentence and Try again in its row, and opens nothing", async ({ page }) => {
    const { row, step, badge, dialog, heading } = await repairing(page);
    await page.keyboard.press("Escape");
    await visit(page, "Settings");
    await expect(heading).toBeFocused();
    const elsewhere = page.getByRole("navigation", { name: "Sections" }).getByRole("link", { name: "Activity", exact: true });
    await elsewhere.focus();
    await move(page, closedEarly);
    await settle(page);
    await settle(page);
    await expect(dialog).toHaveCount(0);
    await expect(elsewhere).toBeFocused();
    await visit(page, "Integrations");
    await expect(row("alex-morgan")).toContainText(early);
    await expect(badge("alex-morgan")).toHaveText("Signed out");
    await expect(step("alex-morgan")).toHaveText("Try again");
    await expect(dialog).toHaveCount(0);
  });

  test("of a new account that failed keeps its row until the person removes it", async ({ page }) => {
    const { row, dialog, first } = await connecting(page);
    await page.keyboard.press("Escape");
    await move(page, closedEarly);
    await expect(row("New account")).toContainText("Not connected");
    await expect(row("New account")).toContainText(early);
    await reread(page);
    await settle(page);
    await row("New account").getByRole("button", { name: "Remove this row" }).press("Enter");
    await expect(first).toBeVisible();
    await expect(dialog).toHaveCount(0);
    await expect(first).toBeFocused();
  });

  test("of a new account that connects takes the focus from Continue to the row of that account", async ({ page }) => {
    const { row, dialog, step } = await connecting(page);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await step("New account").focus();
    await enroll(page, [alex("active")], oneSite);
    await move(page, connected("linkedin-1"));
    await expect(row("New account")).toHaveCount(0);
    await expect(row("alex-morgan").getByRole("link")).toBeFocused();
  });

  test("of a new account has one row at every moment when the list shows the account before the sign-in ends", async ({ page }) => {
    const { row, rows, dialog, badge } = await connecting(page);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(badge("New account")).toHaveText("Signing in");
    await page.evaluate(() => {
      const counts = new Set<number>();
      const look = () => void counts.add(document.querySelectorAll("[data-location] li[data-account]").length);
      look();
      new MutationObserver(look).observe(document, { subtree: true, childList: true });
      Object.assign(window, { rowCounts: () => [...counts] });
    });
    await enroll(page, [alex("active")], oneSite);
    await reread(page);
    await expect(badge("alex-morgan")).toHaveText("Connected");
    await settle(page);
    expect(await page.evaluate(() => window.ownmcpShell.runningAttempts())).toHaveLength(1);
    await expect(rows).toHaveCount(1);
    await move(page, connected("linkedin-1"));
    await settle(page);
    await expect(row("alex-morgan")).toHaveCount(1);
    expect(await page.evaluate(() => (window as unknown as { rowCounts: () => ReadonlyArray<number> }).rowCounts())).toEqual([1]);
  });

  test("of a new account keeps its row when the sign-in to another site ends", async ({ page }) => {
    const { rows, step } = await open(page, []);
    const linkedin = await startedElsewhere(page, { integration: "linkedin" });
    await startedElsewhere(page, { integration: "whatsapp" });
    await reread(page);
    await expect(rows.locator("[data-slot=badge]")).toHaveText(["Signing in", "Signing in"]);
    await enroll(page, [alex("active")]);
    await reread(page);
    await expect(rows.locator("[data-slot=badge]")).toHaveText(["Connected", "Signing in"]);
    await move(page, connected("linkedin-1"), linkedin);
    await settle(page);
    await expect(rows.locator("[data-slot=badge]")).toHaveText(["Connected", "Signing in"]);
    await expect(step("New account")).toHaveText("Continue");
  });

  test("lets every other page load while its follow waits", async ({ page }) => {
    await page.addInitScript(() => Object.assign(window.ownmcpShell, { followsWithin: 25_000, profiles: [{ id: "claude-desktop", label: "Claude Desktop", desktopControl: false }] }));
    await repairing(page);
    await page.keyboard.press("Escape");
    await visit(page, "Assistants");
    await expect(page.locator("[data-location]").getByRole("link", { name: /Claude/ })).toBeVisible();
    await visit(page, "Settings");
    await page.getByRole("link", { name: /App access/ }).click();
    await expect(page.locator("[data-location]").getByText("New accounts", { exact: true })).toBeVisible();
  });

  test("that the command line started has a row and no dialog, and its end shows although another page was open", async ({ page }) => {
    const { badge, dialog, step } = await open(page, [alex("signedOut")]);
    await startedElsewhere(page, { integration: "linkedin", account: "linkedin-1" });
    await reread(page);
    await expect(badge("alex-morgan")).toHaveText("Signing in");
    await expect(step("alex-morgan")).toHaveText("Continue");
    await expect(dialog).toHaveCount(0);
    await visit(page, "Settings");
    await move(page, { refused: { _tag: "RequestDenied" } });
    await settle(page);
    await visit(page, "Integrations");
    await expect(step("alex-morgan")).toHaveText("Try again");
    await expect(page.getByText("LinkedIn did not let OwnMCP check your sign-in. Look in your own browser whether your account works there.")).toBeVisible();
    await expect(dialog).toHaveCount(0);
    expect((await calls(page)).starts).toEqual([]);
  });
});

test.describe("the end of a sign-in", () => {
  test("of the wanted account closes the dialog, and its row says Connected", async ({ page }) => {
    const { dialog, badge, step } = await repairing(page);
    await enroll(page, [alex("active")]);
    await move(page, connected("linkedin-1"));
    await expect(dialog).toHaveCount(0);
    await expect(badge("alex-morgan")).toHaveText("Connected");
    await expect(step("alex-morgan")).toHaveCount(0);
  });

  test("by Cancel closes the dialog without a sentence, and the account stays signed out", async ({ page }) => {
    const { dialog, badge, press, row } = await repairing(page);
    await move(page, waitingToClose);
    await expect(dialog).toHaveAccessibleName("Finish signing in to LinkedIn");
    await press("Cancel").click();
    await expect(dialog).toHaveCount(0);
    await expect(badge("alex-morgan")).toHaveText("Signed out");
    await expect(row("alex-morgan").locator("[data-slot=sign-in-about]")).toHaveCount(0);
    expect((await calls(page)).cancels).toHaveLength(1);
  });

  test("shows as connected when Cancel came too late", async ({ page }) => {
    const { dialog, badge, press } = await repairing(page);
    await move(page, { state: "checking" });
    await set(page, { savingSignIn: true });
    await press("Cancel").click();
    await expect.poll(async () => (await calls(page)).cancels.length).toBe(1);
    await settle(page);
    await expect(dialog).toHaveAccessibleName("Checking your sign-in");
    await expect(badge("alex-morgan")).toHaveText("Signing in");
    await enroll(page, [alex("active")]);
    await move(page, connected("linkedin-1"));
    await expect(dialog).toHaveCount(0);
    await expect(badge("alex-morgan")).toHaveText("Connected");
  });

  test("can be brought about by Cancel also after more than 130 seconds of waiting, and after the dialog was hidden for as long", async ({ page }) => {
    await page.clock.install();
    const { dialog, press, step, badge } = await repairing(page);
    await move(page, waitingToClose);
    const [attempt] = await page.evaluate(() => window.ownmcpShell.runningAttempts());
    const follows = () => page.evaluate(() => window.ownmcpShell.order.filter((entry) => entry.startsWith("follow")).length);
    const waits = async () => {
      const before = await follows();
      for (let seconds = 0; seconds < 140; seconds += 10) {
        await page.clock.runFor("00:10");
        await settle(page);
      }
      expect(await follows()).toBeGreaterThan(before + 5);
    };
    await waits();
    await expect(dialog).toHaveAccessibleName("Finish signing in to LinkedIn");
    await expect(press("Cancel")).toBeEnabled();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await waits();
    await step("alex-morgan").click();
    await expect(press("Cancel")).toBeEnabled();
    await press("Cancel").click();
    await expect.poll(async () => (await calls(page)).cancels).toEqual([attempt]);
    await expect(dialog).toHaveCount(0);
    await expect(badge("alex-morgan")).toHaveText("Signed out");
  });

  test("can be brought about by a second Cancel when the first one had no effect", async ({ page }) => {
    const { dialog, press } = await repairing(page);
    await move(page, waitingToClose);
    await expect(dialog).toHaveAccessibleName("Finish signing in to LinkedIn");
    await set(page, { savingSignIn: true });
    await press("Cancel").click();
    await expect.poll(async () => (await calls(page)).cancels).toHaveLength(1);
    await set(page, { savingSignIn: false });
    await press("Cancel").click();
    await expect(dialog).toHaveCount(0);
    expect((await calls(page)).cancels).toHaveLength(2);
  });

  for (const [key, hold] of holds) {
    for (const [change, before, after, shown] of [
      ["appears", { state: "opening" }, waitingToClose, 1],
      ["goes", waitingToClose, { state: "checking" }, 0],
    ] as const) {
      test(`comes by Cancel when a person holds ${key} on it while Show the window ${change}`, async ({ page }) => {
        const { dialog, press } = await repairing(page);
        await move(page, before);
        await expect(press("Show the window")).toHaveCount(1 - shown);
        await settle(page);
        const letGo = await hold(page, press("Cancel"));
        await move(page, after);
        await expect(press("Show the window")).toHaveCount(shown);
        await settle(page);
        await letGo();
        await expect.poll(async () => ({ open: await dialog.count(), cancels: (await calls(page)).cancels.length, presents: (await calls(page)).presents.length })).toEqual({ open: 0, cancels: 1, presents: 0 });
      });
    }
  }

  for (const [during, before, title] of [
    ["opens its window", { state: "opening" }, "Opening LinkedIn"],
    ["waits for the person", waitingToClose, "Finish signing in to LinkedIn"],
    ["is checked", { state: "checking" }, "Checking your sign-in"],
  ] as const) {
    for (const [end, after] of [
      ["the person closes the window", closedEarly],
      ["it fails", { refused: { _tag: "RequestDenied" } }],
    ] as const) {
      test(`closes with a click where Cancel was, and starts nothing, when ${end} while it ${during}`, async ({ page }) => {
        const { dialog, press } = await repairing(page);
        await move(page, before);
        await expect(dialog).toHaveAccessibleName(title);
        await settle(page);
        const place = await centreOf(press("Cancel"));
        await move(page, after);
        await expect(press("Close")).toBeVisible();
        await settle(page);
        await page.mouse.click(...place);
        await expect.poll(async () => ({ open: await dialog.count(), starts: (await calls(page)).starts.length })).toEqual({ open: 0, starts: 1 });
      });
    }
  }

  const upperEdge = (dialog: Locator) =>
    dialog.evaluate((popup) => {
      const surface = popup.querySelector("[data-slot=dialog-surface]")!;
      return { moving: surface.getAnimations().length > 0, behind: Math.round(surface.getBoundingClientRect().top - popup.getBoundingClientRect().top) };
    });

  for (const [change, before, after] of [
    ["grows for Show the window", { state: "opening" }, waitingToClose],
    ["shrinks for the check", waitingToClose, { state: "checking" }],
  ] as const)
    test(`takes a press on Cancel while its upper edge ${change}`, async ({ page }) => {
      const { dialog, press } = await repairing(page);
      await move(page, before);
      await settle(page);
      const place = await placeOf(press("Cancel"));
      await page.mouse.move(...(await centreOf(press("Cancel"))));
      await holdMotion(page, 80);
      await move(page, after);
      await expect.poll(async () => (await upperEdge(dialog)).behind).not.toBe(0);
      expect(await placeOf(press("Cancel"))).toEqual(place);
      await page.mouse.down();
      await page.mouse.up();
      await expect.poll(async () => ({ open: await dialog.count(), cancels: (await calls(page)).cancels.length, presents: (await calls(page)).presents.length })).toEqual({ open: 0, cancels: 1, presents: 0 });
    });

  test("jumps to its new height for a person who asked for less motion", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    const { dialog, press } = await repairing(page);
    await move(page, { state: "opening" });
    await settle(page);
    const height = (await dialog.boundingBox())!.height;
    await move(page, waitingToClose);
    await expect(press("Show the window")).toBeVisible();
    expect((await dialog.boundingBox())!.height).toBeGreaterThan(height);
    expect(await upperEdge(dialog)).toEqual({ moving: false, behind: 0 });
  });

  for (const [name, size] of lowWindows)
    test(`keeps its buttons in view and in place in a window of ${name}`, async ({ page }) => {
      const { dialog, press } = await repairing(page);
      await resize(page, size);
      await move(page, { state: "opening" });
      await settle(page);
      const place = await placeOf(press("Cancel"));
      const seen = async (...names: ReadonlyArray<string>) => {
        await expect(press(names[0]!)).toBeVisible();
        await settle(page);
        await expect(dialog).toBeInViewport({ ratio: 1 });
        expect(await placeOf(press(names[0]!))).toEqual(place);
        for (const name of names) await expectUncovered(press(name));
      };
      await seen("Cancel");
      await move(page, waitingToClose);
      await expect(press("Show the window")).toBeVisible();
      await seen("Cancel", "Show the window");
      await dialog.locator("[data-slot=scroll-area-viewport]").first().evaluate((element) => void (element.scrollTop = 100_000));
      await seen("Cancel", "Show the window");
      await move(page, { state: "checking" });
      await expect(press("Show the window")).toHaveCount(0);
      await seen("Cancel");
      await move(page, closedEarly);
      await seen("Close", "Try again");
    });

  test("by Cancel before the engine has answered cancels the attempt it then names", async ({ page }) => {
    const { step, press, dialog } = await open(page, [alex("signedOut")]);
    await set(page, { holding: ["account connect"] });
    await step("alex-morgan").click();
    await press("Sign in").click();
    await press("Cancel").click();
    await settle(page);
    await release(page);
    await expect(dialog).toHaveCount(0);
    await expect.poll(async () => (await calls(page)).cancels).toHaveLength(1);
  });

  for (const [by, text] of [
    ["window", early],
    ["engine", "This sign-in ended before you were signed in."],
  ] as const) {
    test(`that the ${by} brought about stays in the dialog with its sentence, and Try again starts the next one`, async ({ page }) => {
      const { dialog, press } = await repairing(page);
      await move(page, { state: "cancelled", by });
      await expect(dialog).toHaveAccessibleName("Sign-in to LinkedIn did not finish");
      await expect(dialog).toHaveAccessibleDescription(text);
      await expect(dialog.getByRole("button")).toHaveText(["Close", "Try again", ""]);
      await press("Try again").click();
      await expect(dialog).toHaveAccessibleName("Opening LinkedIn");
      await expect.poll(async () => (await calls(page)).starts).toHaveLength(2);
    });
  }

  test("with another account names both, offers no second sign-in, and leaves the wanted one disconnected", async ({ page }) => {
    const { step, dialog, press, badge, row } = await open(page, [alex("disconnected"), sam("disconnected")], oneSite);
    await startedElsewhere(page, { integration: "linkedin" });
    await step("alex-morgan").click();
    await press("Sign in").click();
    await expect.poll(async () => (await calls(page)).starts).toHaveLength(1);
    await expect(dialog).toHaveAccessibleName("Opening LinkedIn");
    await enroll(page, [alex("disconnected"), sam("active")], oneSite);
    await move(page, connected("linkedin-2"));
    await expect(dialog).toHaveAccessibleName("sam-lee is connected");
    await expect(dialog).toHaveAccessibleDescription("You signed in to LinkedIn with this account, so alex-morgan stays disconnected. This version of OwnMCP connects one account per site.");
    await expect(dialog.getByRole("button")).toHaveText(["Done", ""]);
    await expect(dialog).not.toContainText("again");
    await expect(row("alex-morgan").locator("[data-slot=sign-in-about]")).toHaveCount(0);
    await press("Done").click();
    await expect(dialog).toHaveCount(0);
    await expect(badge("alex-morgan")).toHaveText("Disconnected");
    await expect(badge("sam-lee")).toHaveText("Connected");
  });

  test("of a new account without Chrome has a row behind the dialog", async ({ page }) => {
    const { first, press, dialog, row } = await open(page, [], oneSite);
    await set(page, { signInRefusal: { refused: { _tag: "BrowserMissing", reason: "absent" } } });
    await first.click();
    await press("Connect").click();
    await expect(dialog).toHaveAccessibleDescription('OwnMCP needs Google Chrome for the sign-in window, but could not find one it can use on your device. Install Google Chrome, then select "Try again".');
    await expect(row("New account")).toContainText("Not connected");
    await press("Close").click();
    await expect(dialog).toHaveCount(0);
    await expect(row("New account").getByRole("button", { name: "Try again LinkedIn" })).toBeVisible();
  });

  const later = new Date(Date.UTC(2026, 11, 3, 14, 10)).toISOString();

  for (const [refused, text, again] of [
    [{ _tag: "AccountIdentityMismatch" }, 'That was a different LinkedIn account, so OwnMCP did not keep the sign-in. Select "Try again" and sign in with alex-morgan.', true],
    [{ _tag: "AccountCheckpoint" }, 'LinkedIn still wants to confirm that it is you. Select "Try again" and finish that in the browser window.', true],
    [{ _tag: "NetworkUnavailable" }, "OwnMCP could not connect. Check your internet connection.", true],
    [{ _tag: "SessionUnavailable" }, 'The browser window did not open, or it ended before you were signed in. You can select "Try again".', true],
    [{ _tag: "SessionUnavailable", signIn: true, reason: "chromeSilent" }, 'Google Chrome did not answer, so OwnMCP could not check your sign-in. You can select "Try again".', true],
    [{ _tag: "StoreLocked", keyringLocked: true }, 'Your device\'s keychain or keyring is locked, so unlock it first. You can select "Try again".', true],
    [{ _tag: "InputInvalid", details: [{ origin: "core", text: "-" }], paths: ["/account"], reason: "dataDeleting" }, 'OwnMCP is still deleting data of this account. You can select "Try again" in a minute.', true],
    [{ _tag: "InputInvalid", details: [{ origin: "core", text: "-" }], paths: ["/account"], reason: "accountDeleting" }, 'This account is being deleted. Select "Add integration" to connect it as a new one.', false],
    [{ _tag: "InputInvalid", details: [{ origin: "core", text: "-" }], paths: ["/account"] }, 'This account is no longer on your device. Select "Add integration" to connect it as a new one.', false],
    [{ _tag: "AccountLimitReached" }, "This version of OwnMCP connects one account per site, and for LinkedIn that is alex-morgan. To connect another one, remove that account first.", false],
    [{ _tag: "IntegrationUnavailable", reason: "not_loaded" }, "OwnMCP cannot get LinkedIn right now. Try again. If this stays, quit OwnMCP and open it again.", true],
    [{ _tag: "IntegrationUnavailable", reason: "not_saved" }, "OwnMCP cannot get LinkedIn right now. Try again. If this stays, quit OwnMCP and open it again.", true],
    [{ _tag: "StoreLocked" }, "OwnMCP cannot open your data. Quit OwnMCP and open it again.", false],
    [{ _tag: "StoreMissing", store: "accounts" }, "A file with your OwnMCP data is missing from your device. If you moved it, put it back, then quit OwnMCP and open it again.", false],
    [{ _tag: "StoreRefused" }, "OwnMCP cannot open your data. Quit OwnMCP and open it again.", false],
    [{ _tag: "CarrierUnavailable" }, "A part of OwnMCP is missing. Install OwnMCP again on your device.", false],
    [{ _tag: "UnicodeUnavailable" }, "A part of OwnMCP is missing. Install OwnMCP again on your device.", false],
  ] as const) {
    test(`with ${refused._tag}${"reason" in refused ? ` ${refused.reason}` : ""}${"keyringLocked" in refused ? " of the keyring" : ""} says why, and offers Try again ${again ? "" : "not "}at all places`, async ({ page }) => {
      const { dialog, step } = await repairing(page);
      await move(page, { refused });
      await expect(dialog).toHaveAccessibleDescription(text);
      await expect(dialog.getByRole("button")).toHaveText(again ? ["Close", "Try again", ""] : ["Close", ""]);
      await expect(step("alex-morgan")).toHaveCount(again ? 1 : 0);
    });
  }

  test("with an integration that needs a newer OwnMCP says so, and offers the link in place of Try again", async ({ page }) => {
    const { dialog, step } = await repairing(page);
    await move(page, { refused: { _tag: "IntegrationUnavailable", reason: "app_outdated" } });
    await expect(dialog.getByRole("status").filter({ hasText: "LinkedIn needs a newer OwnMCP" })).toHaveText("LinkedIn needs a newer OwnMCPThis device has OwnMCP 0.1.0. Get the newest version at ownmcp.dev.");
    await expect(dialog.getByRole("button")).toHaveText(["Copy link", ""]);
    await expect(step("alex-morgan")).toHaveCount(0);
  });

  test("after a site that slowed OwnMCP down names the time, and offers Try again from then on", async ({ page }) => {
    await page.clock.install({ time: new Date(Date.UTC(2026, 11, 3, 14, 0)) });
    const { dialog, step, press } = await repairing(page);
    await move(page, closesItself);
    await expect(dialog).toContainText("It closes by itself");
    await move(page, waitingToClose);
    await expect(dialog).not.toContainText("by itself");
    await move(page, { refused: { _tag: "Cooldown", until: later, untilOrigin: "provider" } });
    const time = await page.evaluate((at) => new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(at)), later);
    await expect(dialog).toHaveAccessibleDescription(`LinkedIn asked OwnMCP to slow down. You can sign in again at ${time}.`);
    await expect(dialog.getByRole("button")).toHaveText(["Close", ""]);
    await press("Close").click();
    await expect(dialog).toHaveCount(0);
    await page.clock.runFor("09:00");
    await expect(step("alex-morgan")).toHaveCount(0);
    await page.clock.runFor("02:00");
    await expect(step("alex-morgan")).toHaveText("Try again");
  });

  test("that a denied request brought about after the window changed its sentence has words for a sign-in", async ({ page }) => {
    const { dialog } = await repairing(page);
    await move(page, closesItself);
    await expect(dialog).toContainText("It closes by itself");
    await move(page, waitingToClose);
    await expect(dialog).toContainText("Close that window once you are signed in.");
    await move(page, { refused: { _tag: "RequestDenied" } });
    await expect(dialog).toHaveAccessibleDescription("LinkedIn did not let OwnMCP check your sign-in. Look in your own browser whether your account works there.");
    await expect(dialog).not.toContainText("tool");
  });
});

test.describe("an engine that restarts during a sign-in", () => {
  test("leaves an offer and starts nothing by itself", async ({ page }) => {
    const { dialog } = await repairing(page);
    await move(page, waitingToClose);
    await expect(dialog).toHaveAccessibleName("Finish signing in to LinkedIn");
    await page.evaluate(() => window.ownmcpShell.restartEngine());
    await settle(page);
    await expect(dialog).toHaveAccessibleName("Finish signing in to LinkedIn");
    await running(page);
    await expect(dialog).toHaveAccessibleName("Sign-in to LinkedIn did not finish");
    await expect(dialog).toHaveAccessibleDescription(noResult);
    await expect(dialog.getByRole("button")).toHaveText(["Close", "Try again", ""]);
    expect((await calls(page)).starts).toHaveLength(1);
  });

  test("shows the account as connected when the list says so", async ({ page }) => {
    const { dialog, badge } = await repairing(page);
    await move(page, waitingToClose);
    await expect(dialog).toHaveAccessibleName("Finish signing in to LinkedIn");
    await page.evaluate(() => window.ownmcpShell.restartEngine());
    await enroll(page, [alex("active")]);
    await running(page);
    await expect(dialog).toHaveCount(0);
    await expect(badge("alex-morgan")).toHaveText("Connected");
    expect((await calls(page)).starts).toHaveLength(1);
  });

  test("before it answered the start shows the account as connected when the list says so", async ({ page }) => {
    const { step, press, dialog, badge } = await open(page, [alex("signedOut")]);
    await set(page, { holding: ["account connect"] });
    await step("alex-morgan").click();
    await press("Sign in").click();
    await expect.poll(() => heldReplies(page)).toBe(1);
    await page.evaluate(() => window.ownmcpShell.restartEngine());
    await enroll(page, [alex("active")]);
    await release(page);
    await running(page);
    await expect(dialog).toHaveCount(0);
    await expect(badge("alex-morgan")).toHaveText("Connected");
    expect((await calls(page)).starts).toHaveLength(1);
  });

  test("before it answered the start leaves an offer, and starts nothing by itself", async ({ page }) => {
    const { step, press, dialog } = await open(page, [alex("signedOut")]);
    await set(page, { holding: ["account connect"] });
    await step("alex-morgan").click();
    await press("Sign in").click();
    await expect.poll(() => heldReplies(page)).toBe(1);
    await page.evaluate(() => window.ownmcpShell.restartEngine());
    await release(page);
    await running(page);
    await expect(dialog).toHaveAccessibleName("Sign-in to LinkedIn did not finish");
    await expect(press("Try again")).toBeVisible();
    expect((await calls(page)).starts).toHaveLength(1);
  });
});

const reachable = (page: Page, answering: boolean) => page.evaluate((answering) => void (window.ownmcpShell.answering = answering), answering);

const refusedOpens = (page: Page) => page.evaluate(() => window.ownmcpShell.refused());

const noAnswer = 'OwnMCP does not answer. You can select "Try again". Quit and reopen OwnMCP if this keeps happening.';

const noResult = 'OwnMCP stopped during this sign-in and has no result for it. You can select "Try again".';

test.describe("an engine that cannot be reached", () => {
  for (const phase of ["running", "stopped"]) {
    test(`while it is ${phase} starts nothing, says so at once, and Try again starts one sign-in`, async ({ page }) => {
      const { step, press, dialog, row, badge } = await open(page, [alex("signedOut")]);
      await step("alex-morgan").click();
      const read = await lists(page);
      if (phase === "running") await reachable(page, false);
      else await enter(page, phase);
      await press("Sign in").click();
      await expect(dialog).toHaveAccessibleName("Sign-in to LinkedIn did not start");
      await expect(dialog).toHaveAccessibleDescription(noAnswer);
      await expect(dialog.getByRole("button")).toHaveText(["Close", "Try again", ""]);
      await expect(row("alex-morgan")).toContainText(noAnswer);
      await expect(badge("alex-morgan")).toHaveText("Signed out");
      expect([(await calls(page)).starts, await lists(page)]).toEqual([[], read]);
      await running(page);
      await press("Try again").click();
      await expect(dialog).toHaveAccessibleName("Opening LinkedIn");
      await expect.poll(async () => (await calls(page)).starts).toHaveLength(1);
    });
  }

  for (const [name, sentence, ended] of [
    ["Cancel", 'Your sign-in is still running. Select "Cancel" again to end it.', "cancels"],
    ["Show the window", 'The browser window did not come to the front. Select "Show the window" again.', "presents"],
  ] as const) {
    test(`says that ${name} had no effect, keeps the focus on the button, and takes the next press`, async ({ page }) => {
      const { dialog, press } = await repairing(page);
      await move(page, waitingToClose);
      await expect(dialog).toHaveAccessibleName("Finish signing in to LinkedIn");
      const line = dialog.locator("[aria-live=polite]").getByText(sentence, { exact: true });
      await press(name).focus();
      await expect(line).toHaveCount(0);
      await reachable(page, false);
      await page.keyboard.press("Enter");
      await expect(line).toBeVisible();
      await expect(press(name)).toBeFocused();
      await expect(dialog).toHaveAccessibleName("Finish signing in to LinkedIn");
      expect((await calls(page))[ended]).toEqual([]);
      await reachable(page, true);
      await page.keyboard.press("Enter");
      await expect.poll(async () => (await calls(page))[ended]).toHaveLength(1);
      await expect(line).toHaveCount(0);
    });
  }

  test("keeps the step of a running sign-in, tries again less and less often, and shows the end once it is there", async ({ page }) => {
    await page.clock.install();
    const { dialog, badge } = await repairing(page);
    await move(page, waitingToClose);
    await expect(dialog).toHaveAccessibleName("Finish signing in to LinkedIn");
    await reachable(page, false);
    await page.clock.runFor("00:02");
    const before = await refusedOpens(page);
    for (let seconds = 0; seconds < 50; seconds += 5) {
      await page.clock.runFor("00:05");
      await settle(page);
    }
    const tries = (await refusedOpens(page)) - before;
    expect(tries).toBeGreaterThan(3);
    expect(tries).toBeLessThan(10);
    await expect(dialog).toHaveAccessibleName("Finish signing in to LinkedIn");
    await enroll(page, [alex("active")]);
    await move(page, connected("linkedin-1"));
    await reachable(page, true);
    await page.clock.runFor("00:16");
    await expect(dialog).toHaveCount(0);
    await expect(badge("alex-morgan")).toHaveText("Connected");
  });

  test("and restarts meanwhile is asked at once when it runs again, and the sign-in ends without a result", async ({ page }) => {
    await page.clock.install();
    const { dialog, press } = await repairing(page);
    await move(page, waitingToClose);
    await expect(dialog).toHaveAccessibleName("Finish signing in to LinkedIn");
    await reachable(page, false);
    for (let seconds = 0; seconds < 40; seconds += 5) {
      await page.clock.runFor("00:05");
      await settle(page);
    }
    await expect(dialog).toHaveAccessibleName("Finish signing in to LinkedIn");
    await page.evaluate(() => window.ownmcpShell.restartEngine());
    await settle(page);
    await running(page);
    for (let steps = 0; steps < 10; steps++) {
      await page.clock.runFor(100);
      await settle(page);
    }
    await expect(dialog).toHaveAccessibleName("Sign-in to LinkedIn did not finish");
    await expect(dialog).toHaveAccessibleDescription(noResult);
    await expect(press("Try again")).toBeVisible();
  });

  test("because it stopped for good ends a running sign-in without a result", async ({ page }) => {
    const { dialog, press, step } = await repairing(page);
    await move(page, waitingToClose);
    await expect(dialog).toHaveAccessibleName("Finish signing in to LinkedIn");
    await page.evaluate(() => window.ownmcpShell.restartEngine());
    await enter(page, "stopped");
    await expect(dialog).toHaveAccessibleName("Sign-in to LinkedIn did not finish");
    await expect(dialog).toHaveAccessibleDescription(noResult);
    await press("Close").click();
    await expect(step("alex-morgan")).toHaveText("Sign in again");
  });

  test("lets Cancel close the dialog of a running sign-in at once, which does not come back", async ({ page }) => {
    const { dialog, press, badge, row } = await repairing(page);
    await move(page, waitingToClose);
    await expect(dialog).toHaveAccessibleName("Finish signing in to LinkedIn");
    await page.evaluate(() => window.ownmcpShell.restartEngine());
    await press("Cancel").click();
    await expect(dialog).toHaveCount(0);
    await expect(badge("alex-morgan")).toHaveText("Signed out");
    const read = await lists(page);
    await running(page);
    await expect.poll(() => lists(page)).toBeGreaterThan(read);
    await settle(page);
    await expect(row("alex-morgan").locator("[data-slot=sign-in-about]")).toHaveCount(0);
    expect((await calls(page)).starts).toHaveLength(1);
  });

  test("before it answered the start lets Cancel close the dialog at once, and leaves the sign-in of another program alone", async ({ page }) => {
    const { step, press, dialog, badge } = await open(page, [alex("signedOut")]);
    await set(page, { holding: ["account connect"] });
    await step("alex-morgan").click();
    await press("Sign in").click();
    await expect.poll(() => heldReplies(page)).toBe(1);
    await page.evaluate(() => window.ownmcpShell.restartEngine());
    await press("Cancel").click();
    await expect(dialog).toHaveCount(0);
    await expect(badge("alex-morgan")).toHaveText("Signed out");
    await set(page, { holding: [] });
    await startedElsewhere(page, { integration: "linkedin", account: "linkedin-1" });
    await running(page);
    await expect(badge("alex-morgan")).toHaveText("Signing in");
    await page.waitForTimeout(1_500);
    expect((await calls(page)).cancels).toEqual([]);
    await expect(dialog).toHaveCount(0);
  });

  for (const [when, failing] of [
    ["", null],
    [" again after it could not be read", { _tag: "StoreLocked" }],
  ] as const) {
    test(`whose answer to the start was lost gets the Cancel of the person when a list shows the sign-in${when}`, async ({ page }) => {
      const { step, press, dialog, badge } = await open(page, [alex("signedOut")]);
      await set(page, { holding: ["account connect"] });
      await step("alex-morgan").click();
      await press("Sign in").click();
      await expect.poll(() => heldReplies(page)).toBe(1);
      const attempts = await page.evaluate(() => window.ownmcpShell.runningAttempts());
      const read = await lists(page);
      await press("Cancel").click();
      await set(page, { holding: [], accountsFailing: failing });
      await page.evaluate(() => window.ownmcpShell.cutConnections());
      await expect.poll(() => lists(page)).toBeGreaterThan(read);
      await expect(dialog).toHaveCount(0);
      await set(page, { accountsFailing: null });
      await expect.poll(async () => (await calls(page)).cancels).toEqual(attempts);
      await expect(badge("alex-morgan")).toHaveText("Signed out");
    });
  }
});

test.describe("an engine that stops in order", () => {
  const stops = async (page: Page) => {
    await page.evaluate(() => {
      const shell = window.ownmcpShell;
      shell.interrupting = ["account connect", "account list"];
      shell.release();
      if (shell.runningAttempts().length > 0) shell.moveSignIn({ state: "waiting", finish: "close_window" });
      setTimeout(() => {
        shell.restartEngine();
        shell.interrupting = [];
      }, 20);
    });
    await page.waitForFunction(() => !window.ownmcpShell.answering && window.ownmcpShell.runningAttempts().length === 0);
    await page.waitForTimeout(100);
  };

  test("while the app follows a sign-in leaves an offer once it runs again", async ({ page }) => {
    const { dialog } = await repairing(page);
    await move(page, waitingToClose);
    await expect(dialog).toHaveAccessibleName("Finish signing in to LinkedIn");
    await stops(page);
    await running(page);
    await expect(dialog).toHaveAccessibleName("Sign-in to LinkedIn did not finish");
    await expect(dialog).toHaveAccessibleDescription(noResult);
  });

  test("before it answered the start leaves an offer once it runs again", async ({ page }) => {
    const { step, press, dialog } = await open(page, [alex("signedOut")]);
    await set(page, { holding: ["account connect"] });
    await step("alex-morgan").click();
    await press("Sign in").click();
    await expect.poll(() => heldReplies(page)).toBe(1);
    await stops(page);
    await running(page);
    await expect(dialog).toHaveAccessibleName("Sign-in to LinkedIn did not finish");
    await expect(press("Try again")).toBeVisible();
    expect((await calls(page)).starts).toHaveLength(1);
  });

  test("while the app reads the accounts is read again once it runs", async ({ page }) => {
    const { badge } = await open(page, [alex("signedOut")]);
    await expect(badge("alex-morgan")).toHaveText("Signed out");
    await set(page, { holding: ["account list"] });
    await reread(page);
    await expect.poll(() => heldReplies(page)).toBe(1);
    await stops(page);
    await enroll(page, [alex("active")]);
    await running(page);
    await expect(badge("alex-morgan")).toHaveText("Connected");
  });
});

test.describe("the sentence of a failed sign-in", () => {
  test("can be closed in the row of an account that stays, and the button of the account is back", async ({ page }) => {
    const { row, step, dialog, badge } = await repairing(page, "disconnected");
    await page.keyboard.press("Escape");
    await enroll(page, [alex("disconnected"), sam("active")]);
    await move(page, { refused: { _tag: "AccountLimitReached" } });
    const about = row("alex-morgan").locator("[data-slot=sign-in-about]");
    await expect(about).toHaveText("This version of OwnMCP connects one account per site, and for LinkedIn that is sam-lee. To connect another one, remove that account first.");
    await expect(step("alex-morgan")).toHaveCount(0);
    await row("alex-morgan").getByRole("button", { name: "Dismiss alex-morgan" }).press("Enter");
    await expect(about).toHaveCount(0);
    await expect(step("alex-morgan")).toHaveText("Connect again");
    await expect(row("alex-morgan").getByRole("link")).toBeFocused();
    await expect(badge("alex-morgan")).toHaveText("Disconnected");
    await expect(dialog).toHaveCount(0);
  });

  test("about the one account of a site leaves by itself once no other account is connected there", async ({ page }) => {
    const { row, step } = await repairing(page, "disconnected");
    await page.keyboard.press("Escape");
    await enroll(page, [alex("disconnected"), sam("active")]);
    await move(page, { refused: { _tag: "AccountLimitReached" } });
    await expect(row("alex-morgan")).toContainText("that is sam-lee");
    await enroll(page, [alex("disconnected"), sam("disconnected")]);
    await reread(page);
    await expect(row("alex-morgan").locator("[data-slot=sign-in-about]")).toHaveCount(0);
    await expect(step("alex-morgan")).toHaveText("Connect again");
  });

  test("can be closed on the page of the account, and its button is back", async ({ page }) => {
    await open(page, [alex("signedOut")], sites, "/accounts/linkedin-1");
    const panel = page.locator("[data-part=use]");
    await startedElsewhere(page, { integration: "linkedin", account: "linkedin-1" });
    await reread(page);
    await expect(panel).toContainText("Signing in to LinkedIn");
    await move(page, { refused: { _tag: "StoreLocked" } });
    await expect(panel).toContainText("Sign-in to LinkedIn did not finishOwnMCP cannot open your data. Quit OwnMCP and open it again.");
    await expect(panel.getByRole("button", { name: "Sign in again" })).toHaveCount(0);
    await panel.getByRole("button", { name: "Dismiss" }).press("Enter");
    await expect(panel).not.toContainText("did not finish");
    await expect(panel.getByRole("button", { name: "Sign in again" })).toBeVisible();
    await expect(panel).toBeFocused();
  });

  test("on the page of the account follows the sign-in also while the accounts cannot be read", async ({ page }) => {
    await open(page, [alex("signedOut")], sites, "/accounts/linkedin-1");
    const panel = page.locator("[data-part=use]");
    await startedElsewhere(page, { integration: "linkedin", account: "linkedin-1" });
    await reread(page);
    await expect(panel).toContainText("Signing in to LinkedIn");
    await set(page, { accountsFailing: { _tag: "StoreLocked" } });
    await reread(page);
    await expect(page.getByRole("alert")).toBeVisible();
    await move(page, closedEarly);
    await expect(panel).toContainText(`Sign-in to LinkedIn did not finish${early}`);
  });

  for (const [name, accounts] of [
    ["an account", [alex("signedOut")]],
    ["a new account", []],
  ] as const) {
    test(`of ${name} can be closed while its site has to rest, and the site is still not asked before its time`, async ({ page }) => {
      await page.clock.install({ time: new Date(Date.UTC(2026, 11, 3, 14, 0)) });
      const { row, dialog, press, first, step } = accounts.length === 0 ? await connecting(page) : await repairing(page);
      await move(page, { refused: { _tag: "Cooldown", until: new Date(Date.UTC(2026, 11, 3, 14, 10)).toISOString(), untilOrigin: "provider" } });
      await expect(dialog).toContainText("asked OwnMCP to slow down");
      await press("Close").click();
      const label = accounts.length === 0 ? "New account" : "alex-morgan";
      await row(label).getByRole("button", { name: accounts.length === 0 ? "Remove this row" : "Dismiss alex-morgan" }).click();
      await expect(page.locator("[data-slot=sign-in-about]")).toHaveCount(0);
      await (accounts.length === 0 ? first : step(label)).click();
      await expect(dialog).toContainText("asked OwnMCP to slow down");
      await expect(dialog.getByRole("button")).toHaveText(["Close", ""]);
      expect((await calls(page)).starts).toHaveLength(1);
    });
  }

  test("that was closed and is open again when its site has rested offers Try again in the open dialog", async ({ page }) => {
    await page.clock.install({ time: new Date(Date.UTC(2026, 11, 3, 14, 0)) });
    const { row, dialog, press, step } = await repairing(page);
    await move(page, { refused: { _tag: "Cooldown", until: new Date(Date.UTC(2026, 11, 3, 14, 10)).toISOString(), untilOrigin: "provider" } });
    await expect(dialog).toContainText("asked OwnMCP to slow down");
    await press("Close").click();
    await row("alex-morgan").getByRole("button", { name: "Dismiss alex-morgan" }).click();
    await step("alex-morgan").click();
    await expect(dialog).toContainText("asked OwnMCP to slow down");
    await page.clock.runFor("11:00");
    await expect(dialog.getByRole("button")).toHaveText(["Close", "Try again", ""]);
    await press("Try again").click();
    await expect.poll(async () => (await calls(page)).starts).toHaveLength(2);
    await expect(dialog).toHaveAccessibleName("Opening LinkedIn");
  });

  test("offers Try again as soon as a person comes back after the device has slept over the time", async ({ page }) => {
    await page.clock.install({ time: new Date(Date.UTC(2026, 11, 3, 14, 0)) });
    const { dialog, press, step } = await repairing(page);
    await move(page, { refused: { _tag: "Cooldown", until: new Date(Date.UTC(2026, 11, 3, 15, 0)).toISOString(), untilOrigin: "provider" } });
    await press("Close").click();
    await expect(dialog).toHaveCount(0);
    await page.clock.setSystemTime(new Date(Date.UTC(2026, 11, 3, 22, 50)));
    await expect(step("alex-morgan")).toHaveCount(0);
    await reread(page);
    await expect(step("alex-morgan")).toHaveText("Try again");
  });

  test("offers Try again within a minute after the device has slept over the time", async ({ page }) => {
    await page.clock.install({ time: new Date(Date.UTC(2026, 11, 3, 14, 0)) });
    const { dialog, press, step } = await repairing(page);
    await move(page, { refused: { _tag: "Cooldown", until: new Date(Date.UTC(2026, 11, 3, 15, 0)).toISOString(), untilOrigin: "provider" } });
    await press("Close").click();
    await expect(dialog).toHaveCount(0);
    await page.clock.setSystemTime(new Date(Date.UTC(2026, 11, 3, 22, 50)));
    await page.clock.runFor("01:00");
    await expect(step("alex-morgan")).toHaveText("Try again");
  });
});

test("a test that moves a sign-in before the first attempt fails with a sentence", async ({ page }) => {
  await expect(move(page, connected("linkedin-1"))).rejects.toThrow("No sign-in has started yet, so nothing can move.");
});

test("the first account shows soon after its sign-in although the list failed once, and the empty page does not come back meanwhile", async ({ page }) => {
  const { dialog, badge } = await connecting(page);
  await page.evaluate(() => {
    const seen = { empty: 0 };
    const look = () => {
      if (document.querySelector("[role=dialog]") === null && document.body.textContent?.includes("Add your first integration") === true) seen.empty += 1;
    };
    new MutationObserver(look).observe(document, { subtree: true, childList: true, characterData: true });
    Object.assign(window, { emptySeen: () => seen.empty });
  });
  await enroll(page, [alex("active")], oneSite);
  await set(page, { accountsFailing: { _tag: "NetworkUnavailable" } });
  await move(page, connected("linkedin-1"));
  await expect(dialog).toHaveCount(0);
  await page.waitForTimeout(1_500);
  await set(page, { accountsFailing: null });
  await expect(badge("alex-morgan")).toHaveText("Connected");
  expect(await page.evaluate(() => (window as unknown as { emptySeen: () => number }).emptySeen())).toBe(0);
});

test("a dialog of a sign-in closes with its page, and the sign-in goes on", async ({ page }) => {
  await open(page, [alex("signedOut")], sites, "/settings");
  await visit(page, "Integrations");
  const { step, press, dialog, badge, heading } = view(page);
  await step("alex-morgan").click();
  await press("Sign in").click();
  await expect(dialog).toHaveAccessibleName("Opening LinkedIn");
  await page.goBack();
  await expect(heading).toHaveText("Settings");
  await expect(dialog).toHaveCount(0);
  await visit(page, "Integrations");
  await expect(badge("alex-morgan")).toHaveText("Signing in");
  await expect(dialog).toHaveCount(0);
});

test.describe("the focus", () => {
  test("goes back to the button that opened the dialog", async ({ page }) => {
    const { step, dialog, press } = await repairing(page);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(step("alex-morgan")).toBeFocused();
    await step("alex-morgan").press("Enter");
    await press("Cancel").click();
    await expect(dialog).toHaveCount(0);
    await expect(step("alex-morgan")).toHaveText("Sign in again");
    await expect(step("alex-morgan")).toBeFocused();
  });

  test("goes to the row of the account when its button is gone", async ({ page }) => {
    const { row, dialog } = await repairing(page);
    await enroll(page, [alex("active")]);
    await move(page, connected("linkedin-1"));
    await expect(dialog).toHaveCount(0);
    await expect(row("alex-morgan").getByRole("link")).toBeFocused();
  });

  test("goes to the row of a new account when the empty page and its button are gone", async ({ page }) => {
    const { row, dialog, first } = await connecting(page);
    await enroll(page, [alex("active")], oneSite);
    await move(page, connected("linkedin-1"));
    await expect(dialog).toHaveCount(0);
    await expect(first).toHaveCount(0);
    await expect(row("alex-morgan").getByRole("link")).toBeFocused();
  });

  test("goes to the heading when the row is gone too", async ({ page }) => {
    const { dialog, heading, press } = await repairing(page);
    await enroll(page, [phone("active")]);
    await reread(page);
    await press("Cancel").click();
    await expect(dialog).toHaveCount(0);
    await expect(heading).toBeFocused();
  });

  test("stays where a person moved it when a result comes late", async ({ page }) => {
    const { dialog, row } = await repairing(page);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    const more = row("alex-morgan").getByRole("button", { name: "More for alex-morgan" });
    await more.focus();
    await move(page, closedEarly);
    await expect(row("alex-morgan")).toContainText(early);
    await settle(page);
    await expect(more).toBeFocused();
  });

  test("stays in another dialog when a result comes late", async ({ page }) => {
    const { dialog, row } = await repairing(page);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await row("alex-morgan").getByRole("button", { name: "More for alex-morgan" }).click();
    await page.getByRole("menuitem", { name: "Remove account" }).click();
    const removal = page.getByRole("dialog", { name: "Remove this account?" });
    await removal.getByRole("button", { name: "Cancel" }).focus();
    await move(page, closedEarly);
    await expect(row("alex-morgan")).toContainText(early);
    await settle(page);
    await expect(dialog).toHaveCount(1);
    await expect(removal.getByRole("button", { name: "Cancel" })).toBeFocused();
  });
});

test.describe("Add integration", () => {
  test("stays on the empty page of a device without a site, and its dialog says that there are none", async ({ page }) => {
    const { first, dialog } = await open(page, [], {});
    await first.click();
    await expect(dialog).toHaveAccessibleName("Add an integration");
    await expect(dialog).toContainText("There are no sites to connect right now");
  });

  test("opens the dialog of the only site at once, and leaves out a site that needs no sign-in", async ({ page }) => {
    const { first, dialog } = await open(page, [], { ...oneSite, weather: { label: "Weather", logo: sites.linkedin.logo, actions: [], auth: "anonymous" } });
    await expect(page.getByText("Add your first integration", { exact: true })).toBeVisible();
    await expect(page.getByText("Sign in to LinkedIn once to connect your account. Your AI assistant can then read it for you.", { exact: true })).toBeVisible();
    await first.click();
    await expect(dialog).toHaveAccessibleName("Connect LinkedIn");
  });

  test("lists two sites, and the one that has its account stands there with its label and state and cannot be pressed", async ({ page }) => {
    const { add, dialog, press } = await open(page, [alex("paused")]);
    await add.click();
    await expect(dialog).toHaveAccessibleName("Add an integration");
    await expect(dialog).toHaveAccessibleDescription("Choose what you want to add.");
    await expect(dialog.getByRole("listitem")).toHaveText(["LinkedInalex-morganPaused", "WhatsAppOpens a browser window"]);
    await expect(dialog.getByRole("listitem").getByRole("button")).toHaveText(["WhatsAppOpens a browser window"]);
    await dialog.getByRole("listitem").getByRole("button").click();
    await expect(dialog).toHaveAccessibleName("Connect WhatsApp");
    await press("Connect").click();
    await expect.poll(async () => (await calls(page)).starts).toEqual([{ integration: "whatsapp" }]);
  });

  test("stays in the header once the only site has its account, and its dialog says that more sites follow", async ({ page }) => {
    const { add, dialog } = await open(page, [alex("signedOut")], oneSite);
    await add.click();
    await expect(dialog).toHaveAccessibleDescription("LinkedIn is the only site so far. New sites appear here by themselves.");
    await expect(dialog.getByRole("listitem")).toHaveText(["LinkedInalex-morganSigned out"]);
  });
});

test.describe("the button of a row", () => {
  test("follows the state of its account, and only the first account in need has a filled one", async ({ page }) => {
    const { step, rows } = await open(page, [
      alex("active"),
      account("linkedin-3", "ann-checked", "linkedin", "checkpoint"),
      account("linkedin-4", "bob-out", "linkedin", "signedOut"),
      account("linkedin-5", "cem-gone", "linkedin", "disconnected"),
      account("linkedin-6", "dan-paused", "linkedin", "paused"),
      account("linkedin-7", "eva-deleting", "linkedin", "deleting"),
      account("linkedin-8", "fay-unsupported", "linkedin", "unsupported"),
    ]);
    await expect(rows.locator("[data-part=step]")).toHaveText(["", "Open LinkedIn", "Sign in again", "Connect again", "Resume", "", ""]);
    const fill = (button: Locator) => button.evaluate((element) => getComputedStyle(element).backgroundColor);
    expect(await fill(step("ann-checked"))).not.toBe(await fill(step("bob-out")));
    expect(await fill(step("bob-out"))).toBe(await fill(step("cem-gone")));
  });

  for (const state of ["checkpoint", "signedOut", "disconnected"] as const) {
    test(`repairs an account that is ${state}`, async ({ page }) => {
      await repairing(page, state);
      await expect.poll(async () => (await calls(page)).starts).toEqual([{ integration: "linkedin", account: "linkedin-1" }]);
    });
  }

  for (const [place, path, more] of [
    ["the list", "/accounts", "More for alex-morgan"],
    ["its page", "/accounts/linkedin-1", "More"],
  ] as const) {
    test(`is in the menu for a connected account on ${place}, and the focus goes back to the menu`, async ({ page }) => {
      const { dialog } = await open(page, [alex("active")], sites, path);
      const menu = page.getByRole("button", { name: more, exact: true });
      await menu.click();
      await page.getByRole("menuitem", { name: "Sign in again" }).click();
      await expect(dialog).toHaveAccessibleName("Sign in to LinkedIn again");
      await expect(dialog).toBeFocused();
      await settle(page);
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(menu).toBeFocused();
    });
  }

  test("stands inside its column at every width, with the whole word", async ({ page }) => {
    const { rows, step } = await open(page, [account("linkedin-5", "cem-gone", "linkedin", "disconnected"), phone("paused")]);
    const edges = async () => {
      const boxes = await Promise.all((await rows.locator("[data-part=step]").all()).map((column) => column.boundingBox()));
      return boxes.map((box) => box === null ? null : [Math.round(box.x), Math.round(box.width)]);
    };
    const [one, other] = await edges();
    expect(one).toEqual(other);
    await resize(page, { width: 390, height: 720 });
    await expect(step("cem-gone")).toBeInViewport({ ratio: 1 });
    expect(await page.locator("[data-location]").evaluate((panel) => panel.scrollWidth - panel.clientWidth)).toBe(0);
  });
});

test.describe("the page of one account", () => {
  const own = async (page: Page, state: AccountState) => {
    const shown = await open(page, [alex(state)], sites, "/accounts/linkedin-1");
    const panel = page.locator("[data-part=use]");
    await expect(panel).toBeVisible();
    return { ...shown, panel, use: page.getByRole("switch", { name: "Assistants and apps can use this account" }) };
  };

  for (const [state, text, button] of [
    ["signedOut", "You are signed out of LinkedInSign in again so that assistants and apps can reach LinkedIn.", "Sign in again"],
    ["checkpoint", "LinkedIn wants to confirm that it is youConfirm it in OwnMCP so that assistants and apps can reach LinkedIn.", "Open LinkedIn"],
    ["disconnected", "Assistants and apps cannot use this account", "Connect again"],
  ] as const) {
    test(`has the sentence and the button for ${state} in place of the switch`, async ({ page }) => {
      const { panel, use, dialog, press } = await own(page, state);
      await expect(panel.locator("[data-sign-in]")).toHaveText(`${text}${button}`);
      await expect(use).toHaveCount(0);
      await panel.getByRole("button", { name: button }).click();
      await press("Sign in").click();
      await expect.poll(async () => (await calls(page)).starts).toHaveLength(1);
      await expect(dialog).toHaveAccessibleName("Opening LinkedIn");
      await page.keyboard.press("Escape");
      await expect(panel.getByRole("button", { name: "Continue" })).toBeFocused();
      await expect(panel).toContainText("Signing in to LinkedIn");
      await expect(page.locator("[data-location] [data-slot=badge]")).toHaveText("Signing in");
      await expect(use).toHaveCount(0);
      await move(page, closedEarly);
      await expect(panel).toContainText(`Sign-in to LinkedIn did not finish${early}Try again`);
    });
  }

  test("hides the switch during a sign-in and shows the earlier pause after it", async ({ page }) => {
    const { panel, use } = await own(page, "paused");
    await expect(use).not.toBeChecked();
    await startedElsewhere(page, { integration: "linkedin", account: "linkedin-1" });
    await reread(page);
    await expect(panel).toContainText("Signing in to LinkedIn");
    await expect(use).toHaveCount(0);
    await move(page, closedEarly);
    await expect(use).not.toBeChecked();
    expect(await page.evaluate(() => window.ownmcpShell.resumes)).toEqual([]);
  });

  test("leaves the focus on Connect again when the accounts are read again", async ({ page }) => {
    const { panel } = await own(page, "disconnected");
    const button = panel.getByRole("button", { name: "Connect again" });
    await button.focus();
    await enroll(page, [account("linkedin-1", "alex-m", "linkedin", "disconnected")]);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.locator("[data-location]").getByText("alex-m", { exact: true })).toBeVisible();
    await settle(page);
    await expect(button).toBeFocused();
  });

  test("offers one Try again when the data of the account is deleted during its sign-in", async ({ page }) => {
    const { panel, dialog } = await own(page, "disconnected");
    const badge = page.locator("[data-location] [data-slot=badge]");
    await startedElsewhere(page, { integration: "linkedin", account: "linkedin-1" });
    await reread(page);
    await expect(badge).toHaveText("Signing in");
    await set(page, { deletion: { state: "disconnected", classes: [{ name: "browser", result: "erased" }, { name: "mirror", result: "held", cause: "locked" }] } });
    await page.getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitem", { name: "Delete data on this device" }).click();
    await dialog.getByRole("button", { name: "Delete data", exact: true }).click();
    await expect(panel).toContainText("Your keyring is locked");
    await move(page, { state: "cancelled", by: "engine" });
    await expect(badge).toHaveText("Disconnected");
    await expect(panel.getByRole("button")).toHaveText(["Try again"]);
    await expect(panel).not.toContainText("did not finish");
  });

  test("deletes the data that a person asked to delete although a sign-in of the account ends as connected during the removal", async ({ page }) => {
    const { dialog } = await own(page, "signedOut");
    const badge = page.locator("[data-location] [data-slot=badge]");
    await startedElsewhere(page, { integration: "linkedin", account: "linkedin-1" });
    await reread(page);
    await expect(badge).toHaveText("Signing in");
    await set(page, { holding: ["account disconnect"] });
    await page.getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitem", { name: "Delete data on this device" }).click();
    await dialog.getByRole("button", { name: "Remove and delete data", exact: true }).click();
    await expect.poll(() => heldReplies(page)).toBe(1);
    const read = await lists(page);
    await move(page, connected("linkedin-1"));
    await expect.poll(() => lists(page)).toBeGreaterThan(read);
    await settle(page);
    await release(page);
    await expect.poll(() => page.evaluate(() => window.ownmcpShell.deletions.length)).toBe(1);
  });

  test("shows a connected account without a button of a sign-in", async ({ page }) => {
    const { panel } = await own(page, "active");
    await expect(panel.getByRole("button")).toHaveCount(0);
  });
});

test("the page Integrations reads the accounts again when a person comes back to it", async ({ page }) => {
  const { rows } = await open(page, [alex("active")]);
  await visit(page, "Settings");
  const before = await lists(page);
  await enroll(page, [alex("active"), phone("active")]);
  await visit(page, "Integrations");
  await expect(rows).toHaveCount(2);
  expect(await lists(page)).toBeGreaterThan(before);
});
