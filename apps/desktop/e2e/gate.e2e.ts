import { expect, test as base, type Page } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { account as held, enroll, heldReplies, lists, release, set } from "./accounts.ts";
import { resize, settle } from "./fixture.ts";

const mockedShell = async () => {
  const result = await build({
    configFile: false,
    logLevel: "silent",
    build: { write: false, minify: false, lib: { entry: fileURLToPath(new URL("./ipc.ts", import.meta.url)), formats: ["iife"], name: "ownmcpIpc" } },
  });
  for (const output of Array.isArray(result) ? result : [result]) {
    if (!("output" in output)) continue;
    const chunk = output.output.find((file) => file.type === "chunk");
    if (chunk !== undefined) return chunk.code;
  }
  throw new Error("Vite built no IPC mock.");
};

const running = { phase: "running", since: 0, episode: 1, version: "0.1.0" };

const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";

const narrow = { width: 600, height: 480 };

type Shown = { readonly inert: boolean; readonly scroll: number | null };

type Shell = { deliver?: (...entries: (string | { place: string })[]) => void; shown?: Shown[]; applied?: number[]; listened?: number; waited?: number; queued?: (readonly [number, string | { place: string }])[]; headless?: number; watching?: boolean; openerXs?: number[] };

const ownTool = (call: string) => ({ link: `ownmcp://tool/linkedin/${call}`, location: `/tool/linkedin/${call}` });

const listenForLinks = (page: Page) =>
  page.addInitScript(() => {
    const internals = (window as unknown as { __TAURI_INTERNALS__: { invoke: (command: string, payload: { listener?: { onmessage: (message: unknown) => void } }, ...rest: unknown[]) => unknown } }).__TAURI_INTERNALS__;
    const invoke = internals.invoke;
    let number = 0;
    const shell = window as Shell;
    shell.shown = [];
    shell.applied = [];
    shell.queued = [];
    internals.invoke = (command, payload, ...rest) => {
      if (command === "links") {
        shell.listened = Date.now();
        shell.deliver = (...entries) => {
          shell.queued = [...(shell.queued ?? []), ...entries.map((entry) => [++number, entry] as const)];
          payload.listener?.onmessage([1, shell.queued]);
        };
      }
      if (command === "links_applied") {
        const { number: done } = payload as unknown as { number: number };
        shell.applied?.push(done);
        shell.waited = Date.now() - (shell.listened ?? 0);
        shell.queued = (shell.queued ?? []).filter(([kept]) => kept > done);
      }
      if (command === "shown")
        shell.shown?.push({
          inert: document.querySelector('[data-slot="sidebar-inset"]')?.hasAttribute("inert") ?? false,
          scroll: document.querySelector('[data-slot="virtual-list-viewport"]')?.scrollTop ?? null,
        });
      return invoke(command, payload, ...rest);
    };
  });

const deliver = async (page: Page, entry: string | { place: string }, location: string) => {
  await page.waitForFunction(() => (window as Shell).deliver !== undefined);
  const before = await page.evaluate(() => (window as Shell).shown?.length ?? 0);
  await page.evaluate((link) => (window as Shell).deliver?.(link), entry);
  await page.waitForFunction((count) => ((window as Shell).shown?.length ?? 0) > count, before);
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", location);
  return page.evaluate(() => (window as Shell).shown?.at(-1));
};

const load = async (page: Page, path: string) => {
  await page.goto(path);
  await expect(page.locator("h1")).toBeFocused();
};

const test = base.extend<object, { ipc: string }>({
  ipc: [async ({}, use) => use(await mockedShell()), { scope: "worker" }],
  page: async ({ page, ipc }, use) => {
    await page.addInitScript({ content: `${ipc}\nwindow.ownmcpShell.answering = true;` });
    await load(page, "/");
    await page.evaluate((state) => window.ownmcpShell.phase(state), running);
    await use(page);
  },
});

type Gate = { readonly run: (name: string) => Promise<Record<string, unknown>> };

const gate = (page: Page, name: string) => page.evaluate((check) => (window as unknown as { __OWNMCP_GATE__: Gate }).__OWNMCP_GATE__.run(check), name);

test("arrow keys, Home, End and Page Down move the focus through the virtual list and Enter opens the message", async ({ page }) => {
  const report = await gate(page, "keys");
  expect(report).toEqual({
    steps: [
      { key: "ArrowDown", focused: "m0002", rendered: true },
      { key: "ArrowDown", focused: "m0003", rendered: true },
      { key: "ArrowDown", focused: "m0004", rendered: true },
      { key: "End", focused: "m0500", rendered: true },
      { key: "Home", focused: "m0001", rendered: true },
      { key: "PageDown", focused: "m0009", rendered: true },
    ],
    opened: "/inbox/m0009",
    selected: "m0009",
    setSize: "500",
    rows: expect.any(Number),
  });
  expect(report["rows"]).toBeLessThan(60);
});

test("a revocation clears the rows and ends the subscription before the next frame", async ({ page }) => {
  const report = await gate(page, "revoke");
  expect(report).toMatchObject({ subscribersBefore: 1, rowsAtNextFrame: 0, subjectsAtNextFrame: 0, revokedShown: true, subscribersAtNextFrame: 0, subscribersAfter: 0 });
  expect(report["rowsBefore"]).toBeGreaterThan(0);
});

test("a revocation forgets the unconfirmed intent, also after a reload", async ({ page }) => {
  expect(await gate(page, "prepare-reopen")).toMatchObject({ intent: "Not confirmed: unread" });
  expect(await gate(page, "revoke")).toMatchObject({ intentsBefore: 1, intentsAtNextFrame: 0 });
  await load(page, "/inbox/m0003");
  await expect(page.locator('[data-test="message"]')).toBeVisible();
  await expect(page.locator('[data-test="intent"]')).toHaveCount(0);
});

test("a write answered after a revocation stores no intent", async ({ page }) => {
  expect(await gate(page, "revoke-during-write")).toEqual({ writes: 1, stored: 0 });
  await load(page, "/inbox/m0003");
  await expect(page.locator('[data-test="message"]')).toBeVisible();
  await expect(page.locator('[data-test="intent"]')).toHaveCount(0);
});

test("a retry clicked as the revocation arrives stores no intent", async ({ page }) => {
  expect(await gate(page, "revoke-in-click")).toEqual({ stored: 0 });
  await load(page, "/inbox/m0003");
  await expect(page.locator('[data-test="message"]')).toBeVisible();
  await expect(page.locator('[data-test="intent"]')).toHaveCount(0);
});

test("a retry clicked as access is revoked and granted again stores no earlier intent", async ({ page }) => {
  expect(await gate(page, "regrant-in-click")).toEqual({ stored: 0 });
  await load(page, "/inbox/m0003");
  await expect(page.locator('[data-test="message"]')).toBeVisible();
  await expect(page.locator('[data-test="intent"]')).toHaveCount(0);
});

test("a write answered after a revocation and a new grant stores no intent", async ({ page }) => {
  expect(await gate(page, "regrant-during-write")).toEqual({ writes: 1, stored: 0 });
});

test("a revocation away from the inbox forgets the unconfirmed intent", async ({ page }) => {
  expect(await gate(page, "prepare-reopen")).toMatchObject({ intent: "Not confirmed: unread" });
  expect(await gate(page, "revoke-elsewhere")).toEqual({ subscribers: 0, storedBefore: 1, stored: 0 });
});

test("a revision gap reloads the snapshot", async ({ page }) => {
  const report = await gate(page, "gap");
  expect(report).toMatchObject({ reloads: 1, skippedShown: true, deliveredShown: true });
  expect(report["clientRevision"]).toBe(report["revision"]);
});

test("an unconfirmed write keeps the intent through a reload and a retry stores it", async ({ page }) => {
  const report = await gate(page, "uncertain");
  expect(report).toMatchObject({ before: true, kept: { badge: "Not confirmed: read", server: true }, afterReload: true, retried: true, server: false });
});

test("apps open in the main window from the launcher and the sidebar", async ({ page }) => {
  const report = await gate(page, "apps");
  expect(report).toEqual({
    fromLauncher: { location: "/app/board", heading: "Board", surface: true, sidebar: "collapsed" },
    reachable: true,
    fromSidebar: { location: "/app/follow-ups", heading: "Follow-ups", surface: true, sidebar: "expanded" },
  });
});

test("a collapsed sidebar takes no keyboard focus", async ({ page }) => {
  await load(page, "/app/board");
  await expect(page.locator('[data-slot="sidebar"]')).toHaveAttribute("data-state", "collapsed");
  await page.locator('[data-sidebar="trigger"]').focus();
  await page.keyboard.press("Shift+Tab");
  expect(await page.evaluate(() => document.activeElement?.closest('[data-slot="sidebar"]') ?? null)).toBeNull();
});

test("a narrow window closes the sidebar sheet after the user picks an app", async ({ page }) => {
  await openSheet(page, "/");
  await page.locator('nav[aria-label="Apps"] a[data-app="follow-ups"]').click();
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/app/follow-ups");
  await expect(page.locator('[data-sidebar="trigger"]')).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator('[data-test="app-surface"]')).toBeInViewport();
});

test("a reopened message far down the list is rendered and takes the keyboard focus", async ({ page }) => {
  await load(page, "/inbox");
  await page.locator('[role="option"]').first().focus();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/inbox/m0500");
  await load(page, "/");
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/inbox/m0500");
  const row = page.locator('[role="option"][data-id="m0500"]');
  await expect(row).toBeInViewport();
  await expect(row).toHaveAttribute("tabindex", "0");
  await expect(page.locator('[role="option"][tabindex="0"]')).toHaveCount(1);
});

test("a list scrolled away from the active row keeps one row in the tab order", async ({ page }) => {
  await load(page, "/inbox");
  await expect(page.locator('[role="option"][data-id="m0001"]')).toHaveAttribute("tabindex", "0");
  await page.locator('[data-slot="virtual-list-viewport"]').evaluate((viewport) => viewport.scrollTo({ top: viewport.scrollHeight }));
  await expect(page.locator('[role="option"][data-id="m0500"]')).toBeVisible();
  await expect(page.locator('[role="option"][data-id="m0001"]')).toHaveCount(0);
  await expect(page.locator('[role="option"][tabindex="0"]')).toHaveCount(1);
});

test("End reaches the last message again after the user scrolls back to the top", async ({ page }) => {
  await load(page, "/inbox");
  await page.locator('[role="option"]').first().focus();
  await page.keyboard.press("End");
  await expect(page.locator('[role="option"][data-id="m0500"]')).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/inbox/m0500");
  await page.locator('[data-slot="virtual-list-viewport"]').evaluate((viewport) => viewport.scrollTo({ top: 0 }));
  await page.locator('[role="option"][data-id="m0001"]').focus();
  await page.keyboard.press("End");
  await expect(page.locator('[role="option"][data-id="m0500"]')).toBeFocused();
});

for (const linked of ["m0003", "m0500"]) {
  test(`a deep link to ${linked} over a saved selection puts the linked message in the tab order`, async ({ page }) => {
    await load(page, "/inbox");
    await page.locator('[role="option"][data-id="m0001"]').click();
    await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/inbox/m0001");
    await page.addInitScript((id) => (window.ownmcpShell.links = [[1, `ownmcp://inbox/${id}`]]), linked);
    await load(page, "/");
    await expect(page.locator("[data-location]")).toHaveAttribute("data-location", `/inbox/${linked}`);
    await expect(page.locator('[role="option"][tabindex="0"]')).toHaveAttribute("data-id", linked);
  });
}

test("a deep link after a keyboard move selects and renders the linked message", async ({ page }) => {
  await listenForLinks(page);
  await load(page, "/inbox/m0001");
  await page.locator('[role="option"][data-id="m0001"]').focus();
  await page.keyboard.press("ArrowDown");
  await expect(page.locator('[role="option"][data-id="m0002"]')).toBeFocused();
  await deliver(page, "ownmcp://inbox/m0500", "/inbox/m0500");
  await expect(page.locator('[role="option"][aria-selected="true"]')).toHaveAttribute("data-id", "m0500");
  await expect(page.locator('[role="option"][tabindex="0"]')).toHaveAttribute("data-id", "m0500");
});

test("a deep link back to an earlier message selects it again after a keyboard move", async ({ page }) => {
  await listenForLinks(page);
  await load(page, "/inbox/m0001");
  await page.locator('[role="option"][data-id="m0001"]').focus();
  await page.keyboard.press("End");
  await expect(page.locator('[role="option"][data-id="m0500"]')).toBeFocused();
  await deliver(page, "ownmcp://inbox/m0003", "/inbox/m0003");
  await deliver(page, "ownmcp://inbox/m0001", "/inbox/m0001");
  const row = page.locator('[role="option"][data-id="m0001"]');
  await expect(row).toBeInViewport();
  await expect(row).toHaveAttribute("aria-selected", "true");
  await expect(row).toHaveAttribute("tabindex", "0");
});

test("a repeated deep link scrolls the list back to the linked message", async ({ page }) => {
  await listenForLinks(page);
  await load(page, "/inbox/m0500");
  await expect(page.locator('[role="option"][data-id="m0500"]')).toBeInViewport();
  await page.locator('nav[aria-label="Sections"] a', { hasText: "Inbox" }).click();
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/inbox");
  await page.locator('[data-slot="virtual-list-viewport"]').evaluate((viewport) => viewport.scrollTo({ top: 0 }));
  await expect(page.locator('[role="option"][data-id="m0001"]')).toBeInViewport();
  await deliver(page, "ownmcp://inbox/m0500", "/inbox/m0500");
  const row = page.locator('[role="option"][data-id="m0500"]');
  await expect(row).toBeInViewport();
  await expect(row).toHaveAttribute("tabindex", "0");
});

const openSheet = async (page: Page, location: string) => {
  await listenForLinks(page);
  await page.setViewportSize(narrow);
  await load(page, location);
  await expect(page.locator('[data-mobile="true"]')).toBeAttached();
  await page.locator('[data-sidebar="trigger"]').click();
  await expect(page.locator('[role="dialog"]')).toBeFocused();
};

test("a shell link to the open message reports the window as shown once the row is in view", async ({ page }) => {
  await listenForLinks(page);
  await load(page, "/inbox/m0500");
  const linked = page.locator('[role="option"][data-id="m0500"]');
  await linked.focus();
  await page.keyboard.press("Home");
  await expect(page.locator('[role="option"][data-id="m0001"]')).toBeFocused();
  await expect(linked).toHaveCount(0);
  const shown = await deliver(page, "ownmcp://inbox/m0500", "/inbox/m0500");
  expect(shown?.scroll).toBeGreaterThan(0);
});

test("the narrow sheet stays closed when a shell link returns to the place where it opened", async ({ page }) => {
  await openSheet(page, "/settings");
  await deliver(page, "ownmcp://inbox/m0003", "/inbox/m0003");
  await deliver(page, { place: "settings" }, "/settings");
  await expect(page.locator('[role="dialog"]')).toBeHidden();
  await expect(page.locator("h1")).toBeFocused();
});

test("a shell link to the open place closes the narrow sheet and focuses the page heading", async ({ page }) => {
  await openSheet(page, "/settings");
  expect(await deliver(page, { place: "settings" }, "/settings")).toMatchObject({ inert: false });
  await expect(page.locator('[role="dialog"]')).toBeHidden();
  await expect(page.locator("h1")).toBeFocused();
});

test("choosing the open place in the narrow sheet closes it and returns the focus to the toggle", async ({ page }) => {
  await openSheet(page, "/settings");
  await page.locator('[role="dialog"] nav[aria-label="Sections"] a', { hasText: "Settings" }).click();
  await expect(page.locator('[role="dialog"]')).toBeHidden();
  await expect(page.locator('[data-sidebar="trigger"]')).toBeFocused();
});

test("a burst of 60 shell links retires each link in order and keeps the page", async ({ page }) => {
  test.setTimeout(60_000);
  await listenForLinks(page);
  await load(page, "/inbox");
  await page.waitForFunction(() => (window as Shell).deliver !== undefined);
  await page.evaluate(() => {
    const shell = window as Shell;
    shell.headless = 0;
    shell.watching = true;
    const watch = () => {
      if (document.querySelector("h1") === null) shell.headless = (shell.headless ?? 0) + 1;
      if (shell.watching) requestAnimationFrame(watch);
    };
    requestAnimationFrame(watch);
  });
  const places = ["ownmcp://settings", "ownmcp://apps", "ownmcp://inbox"];
  for (let link = 0; link < 60; link++) {
    await page.evaluate((entry) => (window as Shell).deliver?.(entry), places[link % places.length] ?? "ownmcp://inbox");
    await page.waitForTimeout(180);
  }
  await page.waitForFunction(() => (window as Shell).applied?.at(-1) === 60, undefined, { timeout: 20_000 });
  expect(await page.evaluate(() => Object.assign(window as Shell, { watching: false }).headless)).toBe(0);
  const applied = await page.evaluate(() => (window as Shell).applied ?? []);
  expect(applied.every((number, at) => at === 0 || number > (applied[at - 1] ?? 0))).toBe(true);
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/inbox");
  await expect(page.locator("h1")).toHaveText("Inbox");
});

test("a shell link after the browser refuses history writes keeps the page and retires", async ({ page }) => {
  await listenForLinks(page);
  await load(page, "/inbox");
  await page.evaluate(() => {
    for (let write = 0; write < 120; write++) {
      try {
        history.pushState(history.state, "", location.href);
      } catch {}
    }
  });
  await deliver(page, "ownmcp://settings", "/settings");
  expect(await page.evaluate(() => (window as Shell).applied)).toEqual([1]);
  await expect(page.locator("h1")).toHaveText("Settings");
});

test("a rejected shell link retires and reports the unchanged destination", async ({ page }) => {
  await listenForLinks(page);
  await load(page, "/settings");
  await deliver(page, "ownmcp://unknown/route", "/settings");
  expect(await page.evaluate(() => (window as Shell).applied)).toEqual([1]);
  await expect(page.locator("h1")).toHaveText("Settings");
});

for (const link of ["ownmcp://tool/linkedin/search_people?keywords=effect", "ownmcp://integration/%GG/../github", "ownmcp://integration/x/./../github"]) {
  test(`the shell link ${link} retires without a navigation`, async ({ page }) => {
    await listenForLinks(page);
    await load(page, "/settings");
    await page.evaluate((state) => window.ownmcpShell.phase(state), running);
    await deliver(page, link, "/settings");
    expect(await page.evaluate(() => (window as Shell).applied)).toEqual([1]);
    await expect(page.locator("h1")).toHaveText("Settings");
  });
}

const follows = async (page: Page, accounts: Parameters<typeof enroll>[1], link: string, location: string) => {
  await listenForLinks(page);
  await load(page, "/settings");
  await page.evaluate((state) => window.ownmcpShell.phase(state), running);
  await expect.poll(() => lists(page)).toBeGreaterThan(0);
  await enroll(page, accounts);
  await deliver(page, link, location);
};

const signInsAsked = (page: Page) => page.evaluate(() => window.ownmcpShell.requests.filter((sent) => sent === "account connect"));

for (const state of ["signedOut", "active"] as const)
  test(`a link to an account that came since the last read and is ${state} opens its page and starts no sign-in`, async ({ page }) => {
    const before = [held("other", "sam-lee", "linkedin", "active")];
    await follows(page, [...before, held("alex", "alex-morgan", "whatsapp", state)], "ownmcp://accounts/alex", "/accounts/alex");
    await expect(page.locator("h1")).toHaveText("WhatsApp");
    await expect(page.locator("[data-sign-in=alex]").getByText("You are signed out of WhatsApp", { exact: true })).toHaveCount(state === "signedOut" ? 1 : 0);
    await settle(page);
    await expect(page).toHaveURL(/\/accounts\/alex$/u);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(await signInsAsked(page)).toEqual([]);
  });

test("a link to an account this device does not have opens the list in place of its page", async ({ page }) => {
  await follows(page, [held("alex", "alex-morgan", "linkedin", "active")], "ownmcp://accounts/nobody", "/accounts");
  await expect(page.locator("h1")).toHaveText("Accounts");
  await page.goBack();
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/settings");
});

test("a link to an account stays on its page and does not call the account gone while the accounts do not load", async ({ page }) => {
  await listenForLinks(page);
  await load(page, "/settings");
  await page.evaluate((state) => window.ownmcpShell.phase(state), running);
  await expect.poll(() => lists(page)).toBeGreaterThan(0);
  await set(page, { accountsFailing: { _tag: "OutcomeUnknown" }, holding: ["account list"] });
  await deliver(page, "ownmcp://accounts/alex", "/accounts/alex");
  await expect.poll(() => heldReplies(page)).toBeGreaterThan(0);
  await set(page, { holding: [] });
  await release(page);
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.getByText("This account is no longer on this device", { exact: true })).toHaveCount(0);
  await settle(page);
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/accounts/alex");
});

test("a link that starts the app opens the page of the account once the engine runs", async ({ page }) => {
  await page.addInitScript(() => {
    const { access } = window.ownmcpShell;
    window.ownmcpShell.access = { ...access, accounts: [{ selector: "alex", label: "alex-morgan", integration: "linkedin", state: "checkpoint" }] };
    window.ownmcpShell.links = [[1, "ownmcp://accounts/alex"]];
  });
  await load(page, "/");
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/accounts/alex");
  await page.evaluate((state) => window.ownmcpShell.phase(state), running);
  await expect(page.locator("[data-sign-in=alex]").getByText("LinkedIn wants to confirm that it is you", { exact: true })).toBeVisible();
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/accounts/alex");
  expect(await signInsAsked(page)).toEqual([]);
});

test("a shell link opens a tool the desktop grant lists with its fields as the draft and calls nothing, also on replay", async ({ page }) => {
  await listenForLinks(page);
  await load(page, "/settings");
  await page.evaluate((state) => window.ownmcpShell.phase(state), running);
  await page.evaluate(() => {
    const hidden = { level: "read" as const, integration: "linkedin", exceptions: ["send_message"] };
    window.ownmcpShell.access = {
      ...window.ownmcpShell.access,
      desktop: {
        grant: { principal: { entry: "desktop" }, selection: { kind: "namedAccounts" }, newTools: "level", known: [], entries: [{ kind: "account", account: "alex-morgan", ...hidden }, { kind: "account", account: "alex-morgan-consulting", ...hidden }] },
        revision: "r1",
      },
    };
  });
  for (const link of [
    "ownmcp://tool/linkedin/search_people?keywords=effect&extra=1",
    "ownmcp://tool/linkedin/search_people?keywords=effect&extra=",
    "ownmcp://tool/linkedin/send_message?text=hi",
    "ownmcp://tool/linkedin/delete_everything",
    "ownmcp://tool/linkedin/search_people?limit=500",
  ]) {
    await deliver(page, link, "/settings");
    await expect(page.locator("h1")).toHaveText("Settings");
  }
  const tool = "/tool/linkedin/search_people?keywords=product+designer&keywords=x";
  await deliver(page, `ownmcp:/${tool}`, "/settings");
  const link = "ownmcp://tool/linkedin/search_people?keywords=product+designer&limit=5";
  await deliver(page, link, "/tool/linkedin/search_people?keywords=product+designer&limit=5");
  await expect(page.getByRole("textbox", { name: "keywords" })).toHaveValue("product designer");
  await expect(page.getByRole("textbox", { name: "limit" })).toHaveValue("5");
  await deliver(page, link, "/tool/linkedin/search_people?keywords=product+designer&limit=5");
  expect(await page.evaluate(() => (window as Shell).applied)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  expect(await page.evaluate(() => window.ownmcpShell.requests.filter((tag) => tag === "catalog call" || tag === "tool call"))).toEqual([]);
});

test("a shell link to a listed tool that arrives while the engine starts opens once the engine runs", async ({ page }) => {
  await listenForLinks(page);
  await load(page, "/settings");
  await page.evaluate(() => {
    window.ownmcpShell.access = {
      ...window.ownmcpShell.access,
      desktop: {
        grant: { principal: { entry: "desktop" }, selection: { kind: "namedAccounts" }, newTools: "level", known: [], entries: [{ kind: "account", account: "alex-morgan", integration: "linkedin", level: "read", exceptions: [] }] },
        revision: "r1",
      },
    };
    window.ownmcpShell.answering = false;
    window.ownmcpShell.phase({ phase: "starting", since: 0, episode: 2, version: "0.1.0" });
  });
  await page.waitForFunction(() => (window as Shell).deliver !== undefined);
  await page.evaluate(() => (window as Shell).deliver?.("ownmcp://tool/linkedin/search_people?keywords=effect"));
  await page.evaluate(() => {
    window.ownmcpShell.answering = true;
    window.ownmcpShell.phase({ phase: "running", since: 0, episode: 2, version: "0.1.0" });
  });
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/tool/linkedin/search_people?keywords=effect");
  await expect(page.getByRole("textbox", { name: "keywords" })).toHaveValue("effect");
});

const send = ownTool("send_message?text=hi");
const search = ownTool("search_people?keywords=effect");

const run = (page: Page) =>
  page.evaluate((state) => {
    window.ownmcpShell.answering = true;
    window.ownmcpShell.phase(state);
  }, running);

const enter = (page: Page, phase: string) =>
  page.evaluate((phase) => {
    window.ownmcpShell.answering = false;
    window.ownmcpShell.phase({ phase, since: 0, episode: 2, version: "0.1.0" });
  }, phase);

const applied = (page: Page) => page.evaluate(() => (window as Shell).applied);

const pass = async (page: Page, time: string) => {
  await page.clock.fastForward(time);
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
};

const coldStart = async (page: Page, link: string) => {
  await listenForLinks(page);
  await page.clock.install();
  await page.addInitScript((link) => {
    window.ownmcpShell.answering = false;
    window.ownmcpShell.links = [[1, link]];
  }, link);
  await load(page, "/inbox");
  await grantSend(page);
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/inbox");
};

const open = async (page: Page, location: string) => {
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", location);
  await expect(page.getByRole("button", { name: "Run" })).toBeVisible();
};

for (const phase of ["starting", "stopped", "paused"]) {
  test(`a cold tool link opens its tool when the engine runs after 15 seconds, the last of them ${phase}`, async ({ page }) => {
    await coldStart(page, send.link);
    await enter(page, phase);
    await pass(page, "00:15");
    expect(await applied(page)).toEqual([]);
    await run(page);
    await open(page, send.location);
    await expect.poll(() => applied(page)).toEqual([1]);
  });
}

test("a cold tool link retires on the open page when the engine does not run within 25 seconds", async ({ page }) => {
  await coldStart(page, send.link);
  await page.clock.runFor("00:26");
  await expect.poll(() => applied(page)).toEqual([1]);
  const waited = await page.evaluate(() => (window as Shell).waited);
  expect(waited).toBeGreaterThanOrEqual(25_000);
  expect(waited).toBeLessThan(26_000);
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/inbox");
});

test("a tool link that waits for the engine leaves a person on the page they opened since", async ({ page }) => {
  await coldStart(page, send.link);
  await page.getByRole("link", { name: "Activity" }).click();
  await expect(page.locator("h1")).toHaveText("Activity");
  await run(page);
  await expect.poll(() => applied(page)).toEqual([1]);
  await settle(page);
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/activity");
});

for (const moved of [false, true]) {
  test(`of two tool links that wait for the engine the newer one opens${moved ? ", also on a page opened between them" : ""}`, async ({ page }) => {
    await listenForLinks(page);
    await load(page, "/settings");
    await grantSend(page);
    await enter(page, "starting");
    await page.waitForFunction(() => (window as Shell).deliver !== undefined);
    await page.evaluate((link) => (window as Shell).deliver?.(link), send.link);
    if (moved) {
      await page.getByRole("link", { name: "Activity" }).click();
      await expect(page.locator("h1")).toHaveText("Activity");
    }
    await page.evaluate((link) => (window as Shell).deliver?.(link), search.link);
    await run(page);
    await expect.poll(() => applied(page)).toContain(2);
    await open(page, search.location);
  });
}

const seenByShell = (page: Page) => page.evaluate(() => ({ applied: (window as Shell).applied, queued: (window as Shell).queued?.map(([number]) => number), shown: (window as Shell).shown?.length }));

const hanging = async (page: Page) => {
  await listenForLinks(page);
  await load(page, "/inbox");
  await grantSend(page);
  await enter(page, "starting");
  await page.waitForFunction(() => (window as Shell).deliver !== undefined);
};

const arrive = (page: Page, ...entries: (string | { place: string })[]) => page.evaluate((entries) => (window as Shell).deliver?.(...entries), entries);

const tray = { place: "settings" };

test("Settings from the tray opens at once past a tool link that waits for the engine, retires both, and stays open when the engine runs", async ({ page }) => {
  await hanging(page);
  const { shown = 0 } = await seenByShell(page);
  await arrive(page, send.link);
  await arrive(page, tray);
  await expect(page.locator("h1")).toHaveText("Settings");
  await expect.poll(() => seenByShell(page)).toEqual({ applied: [2], queued: [], shown: shown + 1 });
  await run(page);
  await expect.poll(() => page.evaluate(() => window.ownmcpShell.requests)).toContain("catalog list");
  await settle(page);
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/settings");
  expect(await seenByShell(page)).toEqual({ applied: [2], queued: [], shown: shown + 1 });
});

test("a tool link behind Settings from the tray waits for the engine and then opens", async ({ page }) => {
  await hanging(page);
  await arrive(page, send.link, tray, search.link);
  await expect(page.locator("h1")).toHaveText("Settings");
  await expect.poll(() => seenByShell(page)).toMatchObject({ applied: [2], queued: [3] });
  await run(page);
  await open(page, search.location);
  await expect.poll(() => seenByShell(page)).toMatchObject({ applied: [2, 3], queued: [] });
});

test("a link without a page behind a tool link that waits for the engine leaves the tool link waiting", async ({ page }) => {
  await hanging(page);
  await arrive(page, send.link);
  await arrive(page, "ownmcp://unknown/route");
  await settle(page);
  expect(await seenByShell(page)).toMatchObject({ applied: [], queued: [1, 2] });
  await run(page);
  await open(page, send.location);
  await expect.poll(() => seenByShell(page)).toMatchObject({ applied: [1, 2], queued: [] });
});

test("a tool link behind an assistant link that still loads reports nothing before the assistant is named", async ({ page }) => {
  await listenForLinks(page);
  await load(page, "/settings");
  await run(page);
  await page.waitForFunction(() => (window as Shell).deliver !== undefined);
  await page.evaluate(() => (window.ownmcpShell.holding = ["client list", "catalog list"]));
  await arrive(page, "ownmcp://assistant/claude-desktop");
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/assistant/claude-desktop");
  const before = await seenByShell(page);
  await arrive(page, search.link);
  await settle(page);
  expect(await seenByShell(page)).toEqual({ ...before, applied: [], queued: [1, 2] });
  await page.evaluate(() => window.ownmcpShell.release());
  await expect.poll(() => seenByShell(page)).toMatchObject({ applied: [1, 2], queued: [] });
});

test("the tray's default place keeps the page of an open window", async ({ page }) => {
  await listenForLinks(page);
  await load(page, "/inbox");
  await deliver(page, "ownmcp://settings", "/settings");
  await deliver(page, { place: "default" }, "/settings");
  await expect(page.locator("h1")).toHaveText("Settings");
  expect(await page.evaluate(() => (window as Shell).applied)).toEqual([1, 2]);
});

test("the tray's default place keeps the inputs of an open tool", async ({ page }) => {
  await listenForLinks(page);
  await load(page, "/tool/mail/send?to=a%40b.example");
  await deliver(page, { place: "default" }, "/tool/mail/send?to=a%40b.example");
  await expect(page).toHaveURL("/tool/mail/send?to=a%40b.example");
});

for (const { opens, title, saved } of [
  { opens: "/accounts", title: "Accounts", saved: null },
  { opens: "/activity", title: "Activity", saved: "/activity" },
  { opens: "/accounts", title: "Accounts", saved: "/nowhere" },
])
  test(`the tray's default place opens ${opens} at launch after ${saved ?? "no page"}`, async ({ page }) => {
    await listenForLinks(page);
    await page.addInitScript((location) => {
      localStorage.clear();
      if (location !== null) localStorage.setItem("ownmcp.view", JSON.stringify({ location, sidebar: true, apps: {}, intents: [] }));
      window.ownmcpShell.links = [[1, { place: "default" }]];
    }, saved);
    await page.goto("/");
    await expect.poll(() => page.evaluate(() => (window as Shell).applied)).toEqual([1]);
    await expect(page.locator("h1")).toHaveText(title);
    await expect(page.locator("[data-location]")).toHaveAttribute("data-location", opens);
  });

test("a link to an assistant the user leaves while it loads retires with the link behind it", async ({ page }) => {
  await listenForLinks(page);
  await load(page, "/settings");
  await page.waitForFunction(() => (window as Shell).deliver !== undefined);
  await page.evaluate(() => {
    window.ownmcpShell.holding = ["client list"];
    (window as Shell).deliver?.("ownmcp://assistant/claude-desktop");
  });
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/assistant/claude-desktop");
  await page.getByRole("link", { name: "Activity" }).click();
  await deliver(page, "ownmcp://unknown/route", "/activity");
  await expect.poll(() => page.evaluate(() => (window as Shell).applied)).toEqual([1, 2]);
});

test("another spelling of the open integration and a rejected link behind it both retire", async ({ page }) => {
  await listenForLinks(page);
  await load(page, "/integration/github");
  await deliver(page, "ownmcp://integration/%67ithub", "/integration/github");
  await deliver(page, "ownmcp://unknown/route", "/integration/github");
  expect(await page.evaluate(() => (window as Shell).applied)).toEqual([1, 2]);
});

test("an assistant link and its repeat retire only once the heading names the assistant or the read fails", async ({ page }) => {
  await listenForLinks(page);
  await load(page, "/settings");
  await run(page);
  await page.waitForFunction(() => (window as Shell).deliver !== undefined);
  const before = await page.evaluate(() => (window as Shell).shown?.length);
  await page.evaluate(() => {
    window.ownmcpShell.holding = ["client list"];
    (window as Shell).deliver?.("ownmcp://assistant/claude-desktop");
  });
  await page.waitForFunction(() => window.ownmcpShell.held() > 0);
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/assistant/claude-desktop");
  await page.evaluate(() => (window as Shell).deliver?.("ownmcp://assistant/claude-desktop"));
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
  expect(await page.evaluate(() => [(window as Shell).applied, (window as Shell).shown?.length])).toEqual([[], before]);
  await page.evaluate(() => window.ownmcpShell.release());
  await expect.poll(() => page.evaluate(() => (window as Shell).applied?.at(-1))).toBe(2);
  await expect(page.locator("h1")).toHaveText("Claude");
  await enter(page, "starting");
  await page.evaluate(() => (window as Shell).deliver?.("ownmcp://assistant/nobody"));
  await expect(page.getByText("Starting OwnMCP", { exact: true })).toBeVisible();
  await settle(page);
  expect(await page.evaluate(() => (window as Shell).applied?.at(-1))).toBe(2);
  await enter(page, "stopped");
  await expect(page.getByRole("alert")).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as Shell).applied?.at(-1))).toBe(3);
});

for (const entry of ["ownmcp://settings", { place: "settings" }]) {
  test(`a shell navigation to ${JSON.stringify(entry)} closes the narrow sheet and focuses the page heading`, async ({ page }) => {
    await listenForLinks(page);
    await page.setViewportSize(narrow);
    await load(page, "/inbox");
    await expect(page.locator('[data-mobile="true"]')).toBeAttached();
    await page.locator('[data-sidebar="trigger"]').click();
    await expect(page.locator('[role="dialog"]')).toBeFocused();
    await deliver(page, entry, "/settings");
    expect(await page.evaluate(() => document.querySelector('[data-slot="sidebar-inset"]')?.hasAttribute("inert"))).toBe(false);
    await expect(page.locator("h1")).toBeFocused();
  });
}

test("the sidebar toggle stays clear of the macOS window buttons in every frame of a narrow window", async ({ browser, ipc }) => {
  const page = await browser.newPage({ viewport: narrow, userAgent: mac });
  await page.addInitScript({ content: `${ipc}\nwindow.ownmcpShell.answering = true;` });
  await page.addInitScript(() => {
    const shell = window as Shell;
    shell.openerXs = [];
    const sample = () => {
      const opener = document.querySelector('[data-sidebar="trigger"]');
      if (opener !== null) shell.openerXs?.push(opener.getBoundingClientRect().x);
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  await load(page, "/settings");
  await expect(page.locator('[data-mobile="true"]')).toBeAttached();
  await settle(page);
  const xs = await page.evaluate(() => (window as Shell).openerXs ?? []);
  expect(xs.length).toBeGreaterThan(0);
  expect(Math.min(...xs)).toBeGreaterThanOrEqual(80);
  await page.close();
});

test("the sidebar toggle takes the focus when a resize or the shortcut hides the focused entry", async ({ page }) => {
  const trigger = page.locator('[data-sidebar="trigger"]');
  await resize(page, narrow);
  await expect(page.locator('[data-mobile="true"]')).toBeAttached();
  await trigger.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator('[role="dialog"]')).toBeFocused();
  await resize(page, { width: 1120, height: 720 });
  await expect(page.locator('[data-mobile="true"]')).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await page.locator('nav[aria-label="Sections"] a').first().focus();
  await resize(page, narrow);
  await expect(trigger).toBeFocused();
  await resize(page, { width: 1120, height: 720 });
  await expect(page.locator('[data-mobile="true"]')).toHaveCount(0);
  await page.locator('nav[aria-label="Sections"] a').first().focus();
  await page.keyboard.press("Control+b");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(trigger).toBeFocused();
});

test("a resize leaves the focus alone after the user clicks outside the sidebar", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 680 });
  await load(page, "/settings");
  await page.locator('nav[aria-label="Sections"] a').first().focus();
  await page.mouse.click(960, 655);
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
  await resize(page, narrow);
  await expect(page.locator('[data-mobile="true"]')).toBeAttached();
  await page.evaluate(() => new Promise((resolve) => { let frames = 12; const next = () => (--frames > 0 ? requestAnimationFrame(next) : resolve(null)); requestAnimationFrame(next); }));
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
});

test("the narrow sidebar sheet takes the focus, keeps the page behind it out of reach and closes on Escape", async ({ page }) => {
  await resize(page, { width: 600, height: 480 });
  await expect(page.locator('[data-mobile="true"]')).toBeAttached();
  const trigger = page.locator('[data-sidebar="trigger"]');
  await trigger.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator('[role="dialog"]')).toBeFocused();
  expect(await page.evaluate(() => document.querySelector('[data-slot="sidebar-inset"]')?.hasAttribute("inert"))).toBe(true);
  await page.keyboard.press("Escape");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(trigger).toBeFocused();
});

test("a restart counts as recovery only once the restarted engine answers", async ({ page }) => {
  await gate(page, "settings");
  await expect(page.locator("#autostart")).toBeEnabled();
  await page.evaluate((state) => window.ownmcpShell.phase(state), { ...running, phase: "stopped" });
  const report = gate(page, "recover");
  await expect.poll(() => page.evaluate(() => window.ownmcpShell.restarts().length)).toBe(1);
  await page.evaluate(() => {
    window.ownmcpShell.answer(0, true);
    window.ownmcpShell.answering = false;
  });
  await page.evaluate((state) => window.ownmcpShell.phase(state), { ...running, episode: 2 });
  expect(await report).toMatchObject({ recovered: false, answered: false });
});

test("the sidebar toggle is the only control that gives an app the whole window", async ({ page }) => {
  const report = await gate(page, "fullscreen");
  expect(report).toMatchObject({ controls: ["trigger"], named: 0 });
  expect(report["sidebarShown"]).toBe(false);
  expect(report["widthAfter"]).toBeGreaterThan(Number(report["widthBefore"]));
  expect(Number(report["insetWidth"])).toBeGreaterThanOrEqual(Number(report["viewport"]) - 16);
});

test("a navigation moves the focus to the page heading and announces its title", async ({ page }) => {
  const report = await gate(page, "announce");
  expect(report).toMatchObject({ location: "/settings", active: { tag: "h1", text: "Settings" }, live: "Settings", focusVisible: true });
});

test("a reload reopens the saved location, the sidebar of each place and the unconfirmed intent", async ({ page }) => {
  expect(await gate(page, "prepare-reopen")).toMatchObject({ location: "/inbox/m0003", sidebar: "expanded", intent: "Not confirmed: unread" });
  await load(page, "/");
  await expect(page.locator("[data-location]")).toBeVisible();
  expect(await gate(page, "reopened")).toEqual({ location: "/inbox/m0003", sidebar: "expanded", intent: "Not confirmed: unread", app: "collapsed" });
});

const grantSend = (page: Page, accounts: readonly string[] = ["alex-morgan"]) =>
  page.evaluate((accounts) => {
    window.ownmcpShell.access = {
      ...window.ownmcpShell.access,
      desktop: {
        grant: {
          principal: { entry: "desktop" },
          selection: { kind: "namedAccounts" },
          newTools: "level",
          known: [],
          entries: accounts.map((account) => ({ kind: "account" as const, account, integration: "linkedin", level: "readWrite" as const, exceptions: [] })),
        },
        revision: "r1",
      },
    };
  }, accounts);

const sendLink = (query: string) => [`ownmcp://tool/linkedin/send_message?${query}`, `/tool/linkedin/send_message?${query}`] as const;

const losing = (page: Page, lost: boolean) =>
  page.evaluate((on) => {
    window.ownmcpShell.failing = on ? { _tag: "OutcomeUnknown" } : null;
  }, lost);

const press = async (page: Page, count: number) => {
  await page.getByRole("button", { name: "Run" }).click();
  await expect.poll(() => page.evaluate(() => window.ownmcpShell.calls.length)).toBe(count);
};

const sentCalls = (page: Page) => page.evaluate(() => window.ownmcpShell.calls.map(({ account, input, intentId }) => ({ account, input, intentId })));

const unknownOutcome = 'OwnMCP cannot tell whether your change arrived on the site. Check there first, and select "Do this again" only if it is missing.';

const intent = /^[A-Za-z0-9_-]{1,128}$/;

test("a link to an open write with its fields in another order retries the write with its intent id after a visit to Settings, and then asks for the next account", async ({ page }) => {
  await listenForLinks(page);
  await load(page, "/settings");
  await page.evaluate((state) => window.ownmcpShell.phase(state), running);
  await grantSend(page);
  await deliver(page, ...sendLink("conversation=c-1&text=hi"));
  await pick(page, "alex-morgan");
  await losing(page, true);
  await press(page, 2);
  await expect(page.getByRole("alert")).toHaveText(unknownOutcome);
  await losing(page, false);
  await page.getByRole("link", { name: "Settings" }).click();
  await expect(page.locator("h1")).toHaveText("Settings");
  await deliver(page, ...sendLink("text=hi&conversation=c-1"));
  await press(page, 3);
  const [first, , retried] = await sentCalls(page);
  expect(first?.intentId).toMatch(intent);
  expect(retried).toEqual(first);
  await expect(page.locator('[data-slot="tool-result"]')).toBeVisible();
  await expect(account(page)).toHaveText("Choose an account");
});

test("a second link to the open tool applies its fields, retries the open write when only the order differs and asks for the account of a changed one", async ({ page }) => {
  await listenForLinks(page);
  await load(page, "/settings");
  await page.evaluate((state) => window.ownmcpShell.phase(state), running);
  await grantSend(page);
  await deliver(page, ...sendLink("conversation=c-1&text=hi"));
  await pick(page, "alex-morgan");
  await losing(page, true);
  await press(page, 2);
  await expect(page.getByRole("alert")).toHaveText(unknownOutcome);
  await deliver(page, ...sendLink("text=hi&conversation=c-1"));
  expect(await page.locator("form input[name]").evaluateAll((inputs) => inputs.map((input) => input.getAttribute("name")))).toEqual(["text", "conversation"]);
  await press(page, 4);
  await expect(page.getByRole("alert")).toHaveText(unknownOutcome);
  await deliver(page, ...sendLink("conversation=c-1&text=bye"));
  await expect(page.getByRole("textbox", { name: "text", exact: true })).toHaveValue("bye");
  await losing(page, false);
  await expect(account(page)).toHaveText("Choose an account");
  await page.getByRole("textbox", { name: "text", exact: true }).press("Enter");
  await expect(account(page)).toBeFocused();
  expect(await sentCalls(page)).toHaveLength(4);
  await pick(page, "alex-morgan");
  await press(page, 5);
  await expect(page.locator('[data-slot="tool-result"]')).toBeVisible();
  expect(await page.evaluate(() => (window as Shell).applied)).toEqual([1, 2, 3]);
  const [first, , reordered, , changed] = await sentCalls(page);
  expect(first?.intentId).toMatch(intent);
  expect(reordered).toEqual(first);
  expect(changed).toEqual({ account: "alex-morgan", input: { conversation: "c-1", text: "bye" }, intentId: expect.stringMatching(intent) });
  expect(changed?.intentId).not.toBe(first?.intentId);
});

const both = ["alex-morgan", "alex-morgan-consulting"];

const account = (page: Page) => page.getByRole("combobox", { name: "Account" });

const pick = async (page: Page, name: string) => {
  await expect(page.getByRole("button", { name: "Run" })).not.toHaveAttribute("disabled");
  await account(page).click();
  await page.getByRole("option", { name, exact: true }).click();
  await expect(account(page)).toHaveText(name);
};

const reopen = async (page: Page, query: string) => {
  await page.getByRole("link", { name: "Settings" }).click();
  await expect(page.locator("h1")).toHaveText("Settings");
  await deliver(page, ...sendLink(query));
};

test("a link back to an open write after another write of the tool succeeds opens it on its account and retries it with its intent id", async ({ page }) => {
  await listenForLinks(page);
  await load(page, "/settings");
  await page.evaluate((state) => window.ownmcpShell.phase(state), running);
  await grantSend(page, both);
  await deliver(page, ...sendLink("conversation=c-1&text=hi"));
  await pick(page, "alex-morgan-consulting");
  await losing(page, true);
  await press(page, 2);
  await expect(page.getByRole("alert")).toHaveText(unknownOutcome);
  await losing(page, false);
  await reopen(page, "conversation=c-1&text=bye");
  await pick(page, "alex-morgan-consulting");
  await press(page, 3);
  await expect(page.locator('[data-slot="tool-result"]')).toBeVisible();
  await reopen(page, "conversation=c-1&text=hi");
  await expect(page.getByRole("textbox", { name: "text", exact: true })).toHaveValue("hi");
  await expect(account(page)).toHaveText("alex-morgan-consulting");
  await press(page, 4);
  const [lost, , other, retried] = await sentCalls(page);
  expect(lost).toEqual({ account: "alex-morgan-consulting", input: { conversation: "c-1", text: "hi" }, intentId: expect.stringMatching(intent) });
  expect(other?.intentId).not.toBe(lost?.intentId);
  expect(retried).toEqual(lost);
});

const openTool = async (page: Page) => {
  await listenForLinks(page);
  await load(page, "/settings");
  await page.evaluate((state) => window.ownmcpShell.phase(state), running);
  await grantSend(page, both);
  await losing(page, true);
  await deliver(page, ...sendLink("conversation=c-1&text=hi"));
};

test("a reopened tool takes the account of the latest open write of the form it shows", async ({ page }) => {
  await openTool(page);
  await pick(page, "alex-morgan-consulting");
  await press(page, 2);
  await pick(page, "alex-morgan");
  await press(page, 4);
  await reopen(page, "conversation=c-1&text=hi");
  await expect(account(page)).toHaveText("alex-morgan");
  await pick(page, "alex-morgan-consulting");
  await press(page, 6);
  await reopen(page, "conversation=c-1&text=hi");
  await expect(account(page)).toHaveText("alex-morgan-consulting");
  const [first, , second, , retried] = await sentCalls(page);
  expect([first?.account, second?.account]).toEqual(["alex-morgan-consulting", "alex-morgan"]);
  expect(retried).toEqual(first);
  expect(second?.intentId).not.toBe(first?.intentId);
});

test("a reopened tool asks for an account when the form it shows has no open write, and each form keeps its own", async ({ page }) => {
  await openTool(page);
  await pick(page, "alex-morgan-consulting");
  await press(page, 2);
  await reopen(page, "conversation=c-1&text=bye");
  await expect(account(page)).toHaveText("Choose an account");
  await pick(page, "alex-morgan");
  await press(page, 4);
  await reopen(page, "conversation=c-1&text=hi");
  await expect(account(page)).toHaveText("alex-morgan-consulting");
  await reopen(page, "conversation=c-1&text=bye");
  await expect(account(page)).toHaveText("alex-morgan");
  const [first, , other] = await sentCalls(page);
  expect([first?.account, other?.account]).toEqual(["alex-morgan-consulting", "alex-morgan"]);
  expect(other?.intentId).not.toBe(first?.intentId);
});
