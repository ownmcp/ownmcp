import type { Page } from "@playwright/test";
import { heldReplies, release, reread } from "./accounts.ts";
import { change } from "./assistants.ts";
import { expect, resize, settle, test } from "./fixture.ts";
import { at, codex, idOf, now, open, pathOf, registered, remoteClaude, removals } from "./registrations.ts";

const whole = "whole client list";

const readOf = (page: Page) => page.evaluate(() => window.ownmcpShell.requests.filter((sent) => sent === "client list").length);

test.use({ timezoneId: "UTC" });

test.describe("the list of assistants", () => {
  test("shows the assistants of this device at once while the key service says nothing for 5 seconds", async ({ page }) => {
    const { row, loading, first } = await open(page, [remoteClaude], { holding: [whole], ticks: true });
    await expect(row("Claude Code")).toContainText("Used 2 minutes ago");
    await expect(loading).toBeVisible();
    await expect(first).toHaveCount(0);
    await expect.poll(() => heldReplies(page)).toBe(1);
    await page.clock.pauseAt(Date.parse(now) + 50_000);
    await page.evaluate((tag) => void setTimeout(() => window.ownmcpShell.release(tag), 5_000), whole);
    await page.clock.runFor(4_900);
    await expect(loading).toBeVisible();
    await expect(row("Claude Code (ownmcp)")).toHaveCount(0);
    await page.clock.runFor(200);
    await page.clock.resume();
    await expect(row("Claude Code (ownmcp)")).toBeVisible();
    await expect(loading).toHaveCount(0);
  });

  test("offers the first assistant only after the private network answered that nobody is signed in", async ({ page }) => {
    const { loading, first, opener } = await open(page, [], { profiles: [], holding: [whole] });
    await expect(loading).toBeVisible();
    await settle(page);
    await expect(first).toHaveCount(0);
    await release(page, whole);
    await expect(first).toBeVisible();
    await expect(loading).toHaveCount(0);
    await expect(opener).toHaveCount(1);
  });

  test("shows no empty page when the only assistants are on the private network", async ({ page }) => {
    const { row, first, opener } = await open(page, [remoteClaude], { profiles: [] });
    await expect(row("Claude Code (ownmcp)")).toBeVisible();
    await expect(first).toHaveCount(0);
    await expect(opener).toBeVisible();
  });

  const conditions = [
    { name: "is in use", entry: registered("one", "Mail helper", { usedAt: at({ minutes: 12 }) }), line: "Used 12 minutes ago" },
    { name: "was not used since it signed in today", entry: registered("one", "Mail helper", { signedInAt: "2026-12-28T14:31:00.000Z" }), line: "Not used yet, signed in today at 14:31" },
    { name: "was not used since it signed in weeks ago", entry: registered("one", "Mail helper", { signedInAt: "2026-12-11T09:40:00.000Z" }), line: "Not used yet, signed in on 11 December" },
    { name: "has a sign-in that ended", entry: registered("one", "Mail helper", { signedInAt: at({ days: 60 }), usedAt: at({ days: 40 }), endsAt: at({ days: 10 }) }), line: "Signed out, used last month" },
    { name: "signed out", entry: registered("one", "Mail helper", { signedInAt: null, usedAt: at({ days: 4 }) }), line: "Signed out, used 4 days ago" },
    { name: "signed out before its first use", entry: registered("one", "Mail helper", { signedInAt: null }), line: "Signed out, never used" },
    { name: "lost its access", entry: registered("one", "Mail helper", { usedAt: at({ days: 21 }), disconnected: true }), line: "Disconnected, used 3 weeks ago" },
  ];

  for (const { name, entry, line } of conditions) {
    test(`says that an assistant ${name}`, async ({ page }) => {
      const { row } = await open(page, [entry]);
      await expect(row("Mail helper").getByText(line, { exact: true })).toBeVisible();
      await expect(row("Mail helper").getByText("Private network", { exact: true })).toBeVisible();
      await expect(row("Mail helper").getByRole("img", { name: "LinkedIn" })).toHaveCount(entry.disconnected === true ? 0 : 1);
    });
  }

  test("puts the private network after this device, the entries of one name together and the latest first", async ({ page }) => {
    const { listed } = await open(page, [
      registered("old", "Codex", { usedAt: at({ days: 5 }) }),
      registered("mail", "Mail helper", { usedAt: at({ hours: 2 }) }),
      registered("new", "Codex", { usedAt: at({ hours: 1 }) }),
      registered("fresh", "Notes agent", { signedInAt: at({ minutes: 5 }), usedAt: at({ days: 9 }) }),
    ]);
    await expect(listed).toHaveText([/^Claude Code/, /^Notes agent/, /^CodexUsed 1 hour ago/, /^CodexUsed 5 days ago/, /^2 sign-ins use the name “Codex”/, /^Mail helper/]);
  });

  test("shows the whole second line beside the account logos in the usual window", async ({ page }) => {
    const { row } = await open(page, [registered("one", "Mail helper", { signedInAt: "2026-12-11T09:40:00.000Z" })]);
    const line = row("Mail helper").getByText("Not used yet, signed in on 11 December", { exact: true });
    await expect(line).toBeVisible();
    expect(await line.evaluate((shown) => shown.scrollWidth - shown.clientWidth)).toBe(0);
  });

  test("names the private network in the second line where the column has no room", async ({ page }) => {
    const { row } = await open(page, [remoteClaude]);
    await expect(row("Claude Code (ownmcp)").getByText("Private network", { exact: true })).toBeVisible();
    await resize(page, { width: 720, height: 720 });
    await expect(row("Claude Code (ownmcp)").getByText("Private network", { exact: true })).toBeHidden();
    await expect(row("Claude Code (ownmcp)").getByText("Private network, used 12 minutes ago", { exact: true })).toBeVisible();
  });

  test("shows a chosen name as it came, on one line, and without the logo of the program it names", async ({ page }) => {
    const long = `claude-code ${"with a very long name ".repeat(12)}\u202Eend`;
    const { listed } = await open(page, [registered("long", long)]);
    const remote = listed.nth(1);
    const name = remote.locator("bdi");
    await expect(name).toHaveText(long.trim());
    expect((await name.boundingBox())?.height).toBeLessThan(30);
    const logo = (index: number) => listed.nth(index).locator("[data-slot=integration-logo]").first().getAttribute("style");
    expect(await logo(1)).not.toBe(await logo(0));
  });

  for (const { unread, title, text } of [
    { unread: "locked", title: "The assistants on your private network are locked", text: "Unlock the keyring of this device. OwnMCP tries again by itself." },
    { unread: "unknown", title: "OwnMCP cannot open the list of assistants", text: "OwnMCP tries again by itself." },
  ] as const) {
    test(`says that the private network is ${unread} beside the assistants of this device, until it can be read`, async ({ page }) => {
      const { main, row, first } = await open(page, [remoteClaude], { registrationsUnread: unread });
      await expect(main.getByRole("status")).toHaveText(`${title}${text}`);
      await expect(row("Claude Code")).toBeVisible();
      await change(page, { profiles: [] });
      await expect(row("Claude Code")).toHaveCount(0);
      await expect(main.getByRole("status")).toHaveText(`${title}${text}`);
      await expect(first).toHaveCount(0);
      await change(page, { registrationsUnread: null });
      await expect(row("Claude Code (ownmcp)")).toBeVisible();
      await expect(main.getByRole("status")).toHaveCount(0);
    });
  }

  test("tells of a lost list once, in the words of the other pages", async ({ page }) => {
    const { main, row } = await open(page, [], { registrationsUnread: "lost", stores: [{ store: "registrations", state: "missing", restartFirst: false, canRenew: true, reason: null, renewedAt: null }] });
    await expect(main.getByText("The file with the assistants on your private network is missing from your device.")).toHaveCount(1);
    await expect(main.getByText("OwnMCP cannot open")).toHaveCount(1);
    await expect(main.getByRole("status")).toHaveCount(0);
    await expect(row("Claude Code")).toBeVisible();
  });

  test("says that the private network is missing while another lost file comes first", async ({ page }) => {
    const { main, row, first } = await open(page, [], {
      registrationsUnread: "lost",
      profiles: [],
      stores: (["journal", "registrations"] as const).map((store) => ({ store, state: "missing", restartFirst: false, canRenew: true, reason: null, renewedAt: null })),
    });
    await expect(main.getByText("OwnMCP cannot open")).toHaveCount(1);
    await expect(main.getByRole("status")).toHaveText("The assistants on your private network did not load.");
    await expect(row("Claude Code")).toHaveCount(0);
    await expect(first).toHaveCount(0);
  });

  test.describe("on Windows", () => {
    test.use({ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko)" });

    test("asks for no unlock", async ({ page }) => {
      const { main } = await open(page, [], { registrationsUnread: "locked" });
      await expect(main.getByRole("status")).toHaveText("OwnMCP cannot open the list of assistantsOwnMCP tries again by itself.");
    });
  });

  test("keeps an unread list from looking like an answer when the read fails", async ({ page }) => {
    const { main, row, first } = await open(page, [remoteClaude], { interrupting: ["client list"], profiles: [] });
    await expect(main.getByRole("alert")).toContainText("Your list of assistants did not load.");
    await expect(first).toHaveCount(0);
    await change(page, { interrupting: [] });
    await expect(row("Claude Code (ownmcp)")).toBeVisible();
    await expect(main.getByRole("alert")).toHaveCount(0);
  });
});

test.describe("while the private network says nothing", () => {
  test("the page of an assistant on this device loads", async ({ page }) => {
    const { main } = await open(page, [], { holding: [whole], path: "/assistant/claude-code" });
    await expect(main.getByText("On this device, used 2 minutes ago", { exact: true })).toBeVisible();
    await expect(main.locator("[data-account]")).toHaveCount(1);
  });

  test("the page of one site of an assistant on this device names the assistant", async ({ page }) => {
    await open(page, [], { holding: [whole], path: "/assistant/claude-code/linkedin" });
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Claude Code / LinkedIn");
  });

  test("Activity loads", async ({ page }) => {
    const { main } = await open(page, [], { holding: [whole], path: "/activity" });
    await expect(main.getByText("Nothing yet", { exact: true })).toBeVisible();
  });

  test("the dialog finds and connects an assistant", async ({ page }) => {
    const { dialog, opener } = await open(page, [], { holding: [whole], connects: { state: "applied", receipt: "0190f3a0-0000-7000-8000-000000000001", destination: "/home/alex/.codex/config.toml", readiness: "unverified", next: "Start Codex again." } });
    await opener.click();
    await dialog.getByRole("button", { name: "Connect Codex", exact: true }).click();
    await expect(dialog).toHaveAccessibleName("Added to Codex");
  });
});

test.describe("the dialog that removes older sign-ins", () => {
  const ask = async (page: Page, entries = codex, options: Parameters<typeof open>[2] = {}) => {
    const shown = await open(page, entries, options);
    const name = entries[0]?.name ?? "";
    const button = page.getByRole("button", { name: `Remove older sign-ins named ${name}`, exact: true });
    await button.click();
    await expect(shown.dialog).toHaveAccessibleName("Remove older sign-ins");
    return { ...shown, button, entries: shown.dialog.getByRole("list", { name: `Sign-ins named ${name}` }).getByRole("listitem"), note: shown.dialog.getByRole("status") };
  };

  const consequence = "What you remove loses its access at once. It can sign in again while Tailscale HTTPS is on.";

  test("keeps the latest, selects what was not used in 30 days and removes it", async ({ page }) => {
    const { dialog, button, entries, note, press, link, listed } = await ask(page);
    await expect(dialog).toHaveAccessibleDescription("3 sign-ins use the name “Codex”. They can come from one computer or from several, and OwnMCP cannot tell which.");
    await expect(entries).toHaveText(["Used today at 13:05Signed in today at 13:02Stays", "Not used yetSigned in on 11 December at 09:40", "Used on 14 November at 17:20Signed in on 2 November at 10:15"]);
    await expect(entries.first().getByRole("checkbox")).toHaveCount(0);
    await expect(dialog.getByRole("checkbox", { name: "Not used yet Signed in on 11 December at 09:40" })).not.toBeChecked();
    await expect(dialog.getByRole("checkbox", { name: "Used on 14 November at 17:20 Signed in on 2 November at 10:15" })).toBeChecked();
    await expect(note).toHaveText(`OwnMCP selected what was not used in the last 30 days. ${consequence}`);
    await expect(press("Cancel")).toBeFocused();
    const before = await readOf(page);
    await press("Remove 1 sign-in").click();
    await expect(dialog).toHaveCount(0);
    expect(await removals(page)).toEqual([idOf("codex3")]);
    await expect(link("codex3")).toHaveCount(0);
    await expect(button).toBeFocused();
    await expect(listed.filter({ hasText: "sign-ins use the name" })).toContainText("2 sign-ins use the name “Codex”");
    await expect.poll(() => readOf(page)).toBeGreaterThan(before);
  });

  test("removes the selected sign-ins one after the other and moves the focus to the one that stays", async ({ page }) => {
    const { dialog, press, link, button } = await ask(page);
    await dialog.getByRole("checkbox", { name: /^Not used yet/ }).click();
    await page.evaluate(() => void (window.ownmcpShell.holding = ["client remove"]));
    await press("Remove 2 sign-ins").click();
    await expect.poll(() => removals(page)).toHaveLength(1);
    await expect(press("Remove 2 sign-ins")).toBeDisabled();
    await expect(press("Remove 2 sign-ins")).toBeFocused();
    await expect.poll(() => heldReplies(page)).toBe(1);
    await release(page);
    await expect(dialog).toHaveCount(0);
    expect((await removals(page)).toSorted()).toEqual([idOf("codex2"), idOf("codex3")]);
    await expect(button).toHaveCount(0);
    await expect(link("codex1")).toBeFocused();
  });

  test("selects nothing while two computers use the same name, and goes back to its button", async ({ page }) => {
    const { dialog, note, press, button } = await ask(page, [remoteClaude, registered("other", remoteClaude.name, { signedInAt: "2026-12-09T08:55:00.000Z", usedAt: at({ hours: 3 }) })]);
    await expect(note).toHaveText(`Nothing is selected, because both were used in the last 30 days. ${consequence}`);
    await expect(press("Remove")).toBeDisabled();
    await dialog.getByRole("checkbox").click();
    await expect(press("Remove 1 sign-in")).toBeEnabled();
    await dialog.getByRole("checkbox").click();
    await expect(press("Remove")).toBeDisabled();
    await press("Cancel").click();
    await expect(dialog).toHaveCount(0);
    await expect(button).toBeFocused();
    expect(await removals(page)).toEqual([]);
  });

  test("keeps a sign-in selected that it could not remove, says why and tries it again", async ({ page }) => {
    const { dialog, entries, press, link } = await ask(page, codex, { keptRegistrations: { [idOf("codex2")]: { _tag: "StoreLocked", keyringLocked: true } } });
    await dialog.getByRole("checkbox", { name: /^Not used yet/ }).click();
    await press("Remove 2 sign-ins").click();
    await expect(dialog.getByRole("alert")).toHaveText("1 sign-in was not removed. Your device's keychain or keyring is locked, so unlock it first. You can try again.");
    await expect(entries).toHaveCount(2);
    await expect(link("codex3")).toHaveCount(0);
    await expect(dialog.getByRole("checkbox")).toBeChecked();
    await page.evaluate(() => void (window.ownmcpShell.keptRegistrations = {}));
    await press("Remove 1 sign-in").click();
    await expect(dialog).toHaveCount(0);
    await expect(link("codex2")).toHaveCount(0);
  });

  test("counts a sign-in as removed that is already gone", async ({ page }) => {
    const { dialog, press } = await ask(page);
    await page.evaluate(() => void (window.ownmcpShell.registrations = window.ownmcpShell.registrations.slice(0, 2)));
    await press("Remove 1 sign-in").click();
    await expect(dialog).toHaveCount(0);
  });
});

test.describe("the page of an assistant on the private network", () => {
  const signOut = "To use it again, sign in to OwnMCP in the assistant. If you do not need it any more, remove it.";

  test("opens from its row and shows its use, its accounts and where its name comes from", async ({ page }) => {
    const { link, main } = await open(page, [remoteClaude]);
    await link("claude").click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Claude Code (ownmcp)");
    await expect(main.getByText("On your private network, used 12 minutes ago", { exact: true })).toBeVisible();
    await expect(main.getByRole("region", { name: "Accounts this assistant can use" }).locator("[data-account]")).toContainText("Read and write");
    await expect(main.getByRole("region", { name: "About this assistant" }).locator("p")).toHaveText(["Signed in on 3 December at 18:12", "If this was not you, remove this assistant.", "Name chosen by the assistant", "Any program can use any name. OwnMCP cannot check it."]);
    await expect(main.getByRole("switch")).toHaveCount(0);
    await expect(main.getByRole("status")).toHaveCount(0);
  });

  test("saves what new accounts allow for this sign-in", async ({ page }) => {
    const { main } = await open(page, [remoteClaude], { path: pathOf("claude") });
    await main.getByRole("button", { name: "Read and write" }).click();
    await page.getByRole("menuitem", { name: "Read only", exact: true }).click();
    await main.getByRole("button", { name: "Save", exact: true }).click();
    await expect(main.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
    expect(await page.evaluate(() => window.ownmcpShell.saves)).toEqual([expect.objectContaining({ grant: expect.objectContaining({ principal: { entry: "tailscale", issuer: remoteClaude.issuer, clientId: remoteClaude.clientId }, selection: { kind: "allAccounts", defaultLevel: "read" } }) })]);
  });

  for (const { name, entry, line, title, text } of [
    { name: "an ended sign-in", entry: { signedInAt: at({ days: 56 }), usedAt: at({ days: 40 }), endsAt: at({ days: 10 }) }, line: "On your private network, used last month", title: "This sign-in ended", text: `Nobody used it for 30 days. ${signOut}` },
    { name: "a sign-out", entry: { signedInAt: null, usedAt: at({ days: 4 }) }, line: "On your private network, used 4 days ago", title: "This assistant signed out", text: signOut },
  ]) {
    test(`says how to go on after ${name}`, async ({ page }) => {
      const { main, remove } = await open(page, [registered("claude", "Claude Code (ownmcp)", entry)], { path: pathOf("claude") });
      await expect(main.getByRole("status")).toHaveText(`${title}${text}`);
      await expect(main.getByText(line, { exact: true })).toBeVisible();
      await expect(main.locator("[data-account]")).toHaveCount(1);
      await expect(remove).toBeVisible();
    });
  }

  test("says when it was first seen after a sign-out, because its last sign-in is gone", async ({ page }) => {
    const { main } = await open(page, [registered("claude", "Claude Code (ownmcp)", { signedInAt: null, registeredAt: "2026-12-27T18:20:00.000Z" })], { path: pathOf("claude") });
    await expect(main.getByText("First seen yesterday at 18:20", { exact: true })).toBeVisible();
    await expect(main.getByText("On your private network, never used", { exact: true })).toBeVisible();
  });

  test("shows no accounts and no failure once it lost its access for good", async ({ page }) => {
    const { main, remove } = await open(page, [{ ...remoteClaude, usedAt: at({ days: 21 }), disconnected: true }], { path: pathOf("claude") });
    await expect(main.getByRole("status")).toHaveText("This assistant lost its access for goodThis device belongs to another Tailscale account now. Remove this entry. To use the assistant again, sign out of OwnMCP there and sign in again.");
    await expect(main.getByText("On your private network, disconnected, used 3 weeks ago", { exact: true })).toBeVisible();
    await settle(page);
    await expect(main.getByRole("region", { name: "Accounts this assistant can use" })).toHaveCount(0);
    await expect(main.getByRole("alert")).toHaveCount(0);
    await expect(remove).toBeVisible();
  });

  test("says that the list is locked in place of its content", async ({ page }) => {
    const { main, remove } = await open(page, [], { registrationsUnread: "locked", path: pathOf("claude") });
    await expect(main.getByRole("status")).toContainText("The assistants on your private network are locked");
    await expect(main.getByRole("alert")).toHaveCount(0);
    await expect(remove).toHaveCount(0);
  });

  test("says that it is gone when the list no longer has it", async ({ page }) => {
    const { main } = await open(page, [], { path: pathOf("claude") });
    await expect(main.getByRole("alert")).toHaveText("This assistant or what it can use did not load. This assistant is no longer in your list. You can choose another assistant in Assistants.");
  });

  test("leads to what it may do on one site, and saves it for this sign-in", async ({ page }) => {
    const { main } = await open(page, [remoteClaude], { path: pathOf("claude") });
    await page.evaluate(() => {
      const { access } = window.ownmcpShell;
      const linkedin = access.integrations["linkedin"];
      if (linkedin !== undefined) window.ownmcpShell.access = { ...access, integrations: { ...access.integrations, linkedin: { ...linkedin, actions: [{ name: "read_inbox", effect: "read", origins: ["https://www.linkedin.com"], entities: [{ id: "conversation" }] }] } } };
    });
    await main.locator("[data-account] a").click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Claude Code (ownmcp) / LinkedIn");
    await expect(main.getByText("This assistant can look things up. Nothing changes on LinkedIn.", { exact: true })).toBeVisible();
    await main.getByRole("checkbox", { name: /read.inbox/i }).click();
    await main.getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.ownmcpShell.saves)).toEqual([expect.objectContaining({ grant: expect.objectContaining({ principal: { entry: "tailscale", issuer: remoteClaude.issuer, clientId: remoteClaude.clientId } }) })]);
  });
});

test.describe("the question before an assistant is removed", () => {
  const ask = async (page: Page, options: Parameters<typeof open>[2] = {}) => {
    const shown = await open(page, [remoteClaude], { path: pathOf("claude"), ...options });
    await shown.remove.click();
    await expect(shown.dialog).toHaveAccessibleName("Remove “Claude Code (ownmcp)”?");
    return shown;
  };

  test("says what ends, what stays and how it can return", async ({ page }) => {
    const { dialog } = await ask(page);
    await expect(dialog).toHaveAccessibleDescription("On your private network");
    await expect(dialog.locator("dl > *")).toHaveText([
      "Ends",
      "Its sign-in and its access to your accounts. A step that is still running can take about a minute to end.",
      "Stays",
      "Your accounts, and what this assistant did in Activity.",
      "Return",
      "It can sign in again while Tailscale HTTPS is on. To keep it out, turn Tailscale HTTPS off.",
    ]);
  });

  test("waits a second before it removes", async ({ page }) => {
    const { dialog, remove, press } = await open(page, [remoteClaude], { path: pathOf("claude"), ticks: true });
    await expect(remove).toBeVisible();
    await page.clock.pauseAt(Date.parse(now) + 50_000);
    await remove.click();
    await page.clock.runFor(900);
    await expect(dialog).toBeVisible();
    await expect(press("Remove")).toBeDisabled();
    await page.clock.runFor(200);
    await expect(press("Remove")).toBeEnabled();
    expect(await removals(page)).toEqual([]);
  });

  test("removes the assistant and opens the list without it", async ({ page }) => {
    const { dialog, press, row } = await ask(page);
    await press("Remove").click();
    await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/assistants");
    await expect(dialog).toHaveCount(0);
    expect(await removals(page)).toEqual([remoteClaude.clientId]);
    await expect(row("Claude Code")).toBeVisible();
    await expect(row("Claude Code (ownmcp)")).toHaveCount(0);
    await expect(page.getByRole("heading", { level: 1, name: "Assistants" })).toBeFocused();
  });

  test("stays open and says why when the removal fails", async ({ page }) => {
    const { dialog, press } = await ask(page, { keptRegistrations: { [remoteClaude.clientId]: { _tag: "NotSaved" } } });
    await press("Remove").click();
    await expect(dialog.getByRole("alert")).toHaveText("Removing this assistant did not finish. Nothing changed. Check if another program, such as a virus scanner, has OwnMCP's files open. You can try again.");
    await expect(press("Remove")).toBeEnabled();
    await reread(page);
    await expect(page.locator("[data-location]")).toHaveAttribute("data-location", pathOf("claude"));
  });
});
