import type { Page } from "@playwright/test";
import { heldReplies, release, reread } from "./accounts.ts";
import { alex, change } from "./assistants.ts";
import { expect, resize, running, settle, test } from "./fixture.ts";
import { at, codex, idOf, open, pathOf, registered, remoteClaude } from "./registrations.ts";

const whole = "whole client list";

const fresh = registered("claude", "Claude Code (ownmcp)", { signedInAt: "2026-12-28T14:31:00.000Z" });

const known = { ...remoteClaude, clientId: idOf("known"), name: "Notes agent" };

const other = registered("mail", "Mail helper", { signedInAt: at({ hours: 1 }) });

const seenIn = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem("ownmcp.view") ?? "{}").seen);

const sidebar = (page: Page) => {
  const sections = page.getByRole("navigation", { name: "Sections" });
  return { marked: sections.getByRole("link", { name: "Assistants New", exact: true }), plain: sections.getByRole("link", { name: "Assistants", exact: true }) };
};

const notice = "Did you sign this assistant in?It signed in today at 14:31 and can read and write in every account. If this was not you, remove it.";

const show = async (page: Page, registrations: Parameters<typeof open>[1], options: Parameters<typeof open>[2] = {}) => {
  const shown = await open(page, registrations, { seen: [], ...options });
  const badges = shown.main.getByText("New", { exact: true });
  return { ...shown, ...sidebar(page), badges, notice: shown.main.getByRole("status").filter({ hasText: "Did you sign this assistant in?" }) };
};

test.use({ timezoneId: "UTC" });

test.describe("an assistant that nobody has looked at", () => {
  test("is new in the sidebar and in the list, by keyboard and for a screen reader, until its page was open", async ({ page }) => {
    const { marked, plain, main, link, badges, notice: asks } = await show(page, [fresh, known], { seen: [known.clientId] });
    await expect(marked).toBeVisible();
    await expect(badges).toHaveCount(1);
    await expect(main.getByRole("link", { name: /^Claude Code \(ownmcp\) New\b/ })).toHaveAttribute("href", pathOf("claude"));
    await link("claude").focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Claude Code (ownmcp)");
    await expect(asks).toHaveText(notice);
    await expect(badges).toBeVisible();
    await expect(plain).toBeVisible();
    await expect(marked).toHaveCount(0);
    await reread(page);
    await settle(page);
    await expect(asks).toHaveText(notice);
    await plain.click();
    await expect(link("claude")).toBeVisible();
    await expect(badges).toHaveCount(0);
    await link("claude").click();
    await expect(main.getByText("On your private network, not used yet", { exact: true })).toBeVisible();
    await expect(main.locator("[data-account]")).toHaveCount(1);
    await expect(badges).toHaveCount(0);
    await expect(asks).toHaveCount(0);
  });

  test("shows up in the sidebar while another page is open", async ({ page }) => {
    const { marked, plain } = await show(page, [], { path: "/activity" });
    await expect(plain).toBeVisible();
    await change(page, { registrations: [fresh] });
    await expect(marked).toBeVisible();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Activity");
  });

  test("shows up in the open list with the next read", async ({ page }) => {
    const { marked, badges, row } = await show(page, []);
    await expect(row("Claude Code")).toBeVisible();
    await change(page, { registrations: [fresh] });
    await expect(badges).toHaveCount(1);
    await expect(marked).toBeVisible();
  });

  test("keeps the word in the sidebar until the last page was open", async ({ page }) => {
    const { marked, plain, main, link, badges } = await show(page, [fresh, other]);
    await expect(badges).toHaveCount(2);
    await link("claude").click();
    await expect(main.getByText("On your private network, not used yet", { exact: true })).toBeVisible();
    await marked.click();
    await expect(badges).toHaveCount(1);
    await link("mail").click();
    await expect(plain).toBeVisible();
    expect(await seenIn(page)).toEqual([fresh.clientId, other.clientId]);
  });

  test("stays seen after a restart", async ({ page }) => {
    const first = await show(page, [fresh], { path: pathOf("claude") });
    await expect(first.notice).toBeVisible();
    const seen = await seenIn(page);
    expect(seen).toEqual([fresh.clientId]);
    const second = await show(page, [fresh], { path: pathOf("claude"), seen });
    await expect(second.main.locator("[data-account]")).toHaveCount(1);
    await expect(second.badges).toHaveCount(0);
    await expect(second.notice).toHaveCount(0);
  });

  test("is new too when it signed in before the window kept a list of seen ones, and the rest of the saved window stays", async ({ page }) => {
    await page.evaluate(() => localStorage.setItem("ownmcp.view", JSON.stringify({ location: "/activity", sidebar: true, apps: {}, width: 320, intents: [] })));
    await page.goto("/");
    await page.evaluate((registrations) => void Object.assign(window.ownmcpShell, { registrations }), [fresh]);
    await running(page);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Activity");
    await expect(sidebar(page).marked).toBeVisible();
    await page.goto(pathOf("claude"));
    await page.evaluate((registrations) => void Object.assign(window.ownmcpShell, { registrations }), [fresh]);
    await running(page);
    await expect.poll(() => seenIn(page)).toEqual([fresh.clientId]);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem("ownmcp.view") ?? "{}").width)).toBe(320);
  });
});

test.describe("the list of seen assistants", () => {
  test("loses the ones that were removed", async ({ page }) => {
    await show(page, [fresh], { seen: [fresh.clientId, idOf("gone")], path: "/activity" });
    await expect.poll(() => seenIn(page)).toEqual([fresh.clientId]);
  });

  test("stays while the list of assistants is locked", async ({ page }) => {
    const { main, plain } = await show(page, [fresh], { seen: [fresh.clientId], registrationsUnread: "locked" });
    await expect(main.getByRole("status")).toContainText("are locked");
    await expect(plain).toBeVisible();
    expect(await seenIn(page)).toEqual([fresh.clientId]);
    await change(page, { registrationsUnread: null });
    await expect(main.getByText("Claude Code (ownmcp)", { exact: true })).toBeVisible();
    await expect(plain).toBeVisible();
  });
});

test.describe("the sidebar without an answer", () => {
  test("says nothing of new assistants while the list loads", async ({ page }) => {
    const { plain, marked } = await show(page, [fresh], { holding: [whole], path: "/activity" });
    await expect.poll(() => heldReplies(page)).toBe(1);
    await expect(plain).toBeVisible();
    await release(page, whole);
    await expect(marked).toBeVisible();
  });

  for (const path of ["/activity", "/assistants"])
    test(`keeps the word on ${path} when the list can no longer be read`, async ({ page }) => {
      const { marked } = await show(page, [fresh], { path });
      await expect(marked).toBeVisible();
      await change(page, { registrationsUnread: "locked", holding: [whole] });
      await expect.poll(() => heldReplies(page)).toBe(1);
      await release(page, whole);
      await settle(page);
      await expect(marked).toBeVisible();
    });
});

test.describe("the notice on the page of a new assistant", () => {
  const limited = { principal: { entry: "tailscale", issuer: fresh.issuer, clientId: fresh.clientId }, selection: { kind: "allAccounts", defaultLevel: "readWrite" }, newTools: "level", known: [], entries: [{ kind: "account", account: alex[0].selector, integration: "linkedin", level: "read", exceptions: [] }] } as const;

  test("leaves out an access that somebody lowered already", async ({ page }) => {
    const { notice: asks, main } = await show(page, [fresh], { path: pathOf("claude"), grants: { [fresh.clientId]: limited } });
    await expect(main.locator("[data-account]")).toContainText("Read only");
    await expect(asks).toHaveText("Did you sign this assistant in?It signed in today at 14:31. If this was not you, remove it.");
  });

  for (const { name, entry, title, accounts } of [
    { name: "signed out", entry: registered("claude", "Claude Code (ownmcp)", { signedInAt: null }), title: "This assistant signed out", accounts: 1 },
    { name: "lost its access", entry: { ...fresh, disconnected: true as const }, title: "This assistant lost its access for good", accounts: 0 },
  ])
    test(`gives way to the state of an assistant that ${name}, and the badge stays`, async ({ page }) => {
      const { main, badges } = await show(page, [entry], { path: pathOf("claude") });
      await expect(main.getByRole("status")).toContainText(title);
      await expect(main.locator("[data-account]")).toHaveCount(accounts);
      await settle(page);
      await expect(main.getByRole("status")).toHaveCount(1);
      await expect(badges).toBeVisible();
    });

  test("leads to the removal, which leaves nothing new behind", async ({ page }) => {
    const { remove, press, plain, badges } = await show(page, [fresh], { path: pathOf("claude") });
    await remove.click();
    await press("Remove").click();
    await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/assistants");
    await expect(plain).toBeVisible();
    await expect(badges).toHaveCount(0);
    await expect.poll(() => seenIn(page)).toEqual([]);
  });
});

test("the badge of a new assistant stays beside a long name", async ({ page }) => {
  const long = registered("claude", `Research helper ${"with a very long name ".repeat(12)}`.trim(), { signedInAt: "2026-12-28T14:31:00.000Z" });
  const { badges, link } = await show(page, [long, ...codex.slice(0, 1)], { seen: [idOf("codex1")] });
  for (const width of [1120, 720]) {
    await resize(page, { width, height: 720 });
    await expect(badges).toBeInViewport({ ratio: 1 });
  }
  await link("claude").click();
  await expect(badges).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
});
