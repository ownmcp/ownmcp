import type { Locator, Page } from "@playwright/test";
import type { AccountState, Grant } from "@ownmcp.dev/contracts/grant";
import { readFile } from "node:fs/promises";
import { enter, reread } from "./accounts.ts";
import { assistant, change, inSettings, openAssistants } from "./assistants.ts";
import { expect, running, settle, test } from "./fixture.ts";
import type { MockedShell } from "./ipc.ts";

const drawing = (radius: number) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="${radius}"/></svg>`;

const names = ["LinkedIn", "WhatsApp", "Gmail", "Calendar", "Notion", "Slack", "GitHub", "Linear", "Figma", "Dropbox", "Trello", "Asana"];

const slug = (name: string) => name.toLowerCase();

const held = (name: string, state: AccountState = "active", number = 1) => ({ selector: `${slug(name)}-${number}`, label: `${slug(name)} ${number}`, integration: slug(name), state });

const grantOf = (profile: string, change: Partial<Grant> = {}): Grant => ({ principal: { entry: "stdio", profile }, selection: { kind: "allAccounts", defaultLevel: "read" }, newTools: "level", known: [], entries: [], ...change });

const only = (profile: string, accounts: ReadonlyArray<ReturnType<typeof held>>) =>
  grantOf(profile, { selection: { kind: "namedAccounts" }, entries: accounts.map(({ selector, integration }) => ({ kind: "account", account: selector, integration, level: "read", exceptions: [] })) });

type Setup = { readonly accounts: ReadonlyArray<ReturnType<typeof held>>; readonly profiles?: MockedShell["profiles"]; readonly grants?: ReadonlyArray<Grant>; readonly unreadable?: ReadonlyArray<string> };

const code = { id: "claude-code", label: "claude-code", desktopControl: false };

const open = async (page: Page, { accounts, profiles = [code], grants = [grantOf("claude-code")], unreadable = [] }: Setup, path = "/assistants") => {
  await page.goto(path);
  await page.evaluate(
    ({ accounts, integrations, profiles, grants, unreadable }) => {
      Object.assign(window.ownmcpShell, { profiles, grants, unreadableGrants: unreadable, access: { ...window.ownmcpShell.access, accounts, integrations } });
    },
    {
      accounts,
      profiles,
      unreadable,
      integrations: Object.fromEntries(names.map((name, index) => [slug(name), { label: name, logo: drawing(index + 1), actions: [{ name: "read_inbox", effect: "read" as const, origins: ["https://www.example.com"], entities: [] }] }])),
      grants: Object.fromEntries(grants.map((grant) => [grant.principal.entry === "stdio" ? grant.principal.profile : "", grant])),
    },
  );
  await running(page);
};

const row = (page: Page, name: string) => page.locator("[data-location]").getByRole("listitem").filter({ has: page.getByText(name, { exact: true }) });

const icon = (row: Locator, name: string) => row.getByRole("img", { name, exact: true }).or(row.getByRole("link", { name, exact: true }));

const number = (row: Locator) => row.getByText(/^\+\d+$/).filter({ visible: true });

const box = async (part: Locator) => {
  const found = await part.boundingBox();
  if (found === null) throw new Error("This part of the row has no box.");
  return found;
};

const tone = (icon: Locator) => icon.locator("[data-slot=integration-logo]").evaluate((logo) => getComputedStyle(logo).backgroundColor);

const drawn = (part: Locator) => part.locator("[data-slot=integration-logo]").first().evaluate((logo) => decodeURIComponent(getComputedStyle(logo).maskImage));

const word = (page: Page) => page.locator("[data-slot=tooltip-content]").filter({ visible: true });

const file = (name: string) => readFile(new URL(`../../../packages/actions/logos/${name}.svg`, import.meta.url), "utf8");

const pathIn = (svg: string) => / d="([^"]+)"/.exec(svg)?.[1] ?? "no path";

const point = async (page: Page, part: Locator) => {
  await expect(part).toBeVisible();
  await settle(page);
  const { x, y, width, height } = await box(part);
  await page.mouse.move(x + width / 2, y + height / 2);
};

test.describe("the accounts of an assistant", () => {
  for (const { width, sites, shown } of [
    { width: 1120, sites: 12, shown: 10 },
    { width: 768, sites: 12, shown: 5 },
    { width: 600, sites: 12, shown: 5 },
    { width: 1120, sites: 11, shown: 11 },
    { width: 1120, sites: 8, shown: 8 },
    { width: 600, sites: 8, shown: 5 },
    { width: 600, sites: 6, shown: 6 },
  ]) {
    test(`of ${sites} sites at ${width} px show ${shown} icons from the left ${shown === sites ? "and no number" : `and the number ${sites - shown}`}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 720 });
      await open(page, { accounts: names.slice(0, sites).map((name) => held(name)) });
      const code = row(page, "Claude Code");
      const icons = code.getByRole("img");
      await expect(icons).toHaveCount(shown);
      expect(await icons.evaluateAll((all) => all.map((one) => one.getAttribute("aria-label")))).toEqual(names.slice(0, shown));
      await expect(number(code)).toHaveText(shown === sites ? [] : [`+${sites - shown}`]);
      const parts = [...(await icons.all()), ...(await number(code).all()), code.locator("svg").last()];
      const boxes = await Promise.all(parts.map(box));
      for (const [index, next] of boxes.slice(1).entries()) expect(next.x).toBeGreaterThanOrEqual((boxes[index]?.x ?? Infinity) + (boxes[index]?.width ?? 0));
    });
  }

  test("follow the order of the page Integrations and leave out a site without a level", async ({ page }) => {
    const accounts = [held("Slack"), held("Gmail"), held("LinkedIn"), held("Notion")];
    const grant = only("claude-code", accounts.toReversed());
    await open(page, { accounts, grants: [{ ...grant, entries: grant.entries.map((entry) => (entry.integration === "gmail" ? { ...entry, level: "none" } : entry)) }] });
    await expect(row(page, "Claude Code").getByRole("img", { name: "Slack" })).toBeVisible();
    expect(await row(page, "Claude Code").getByRole("img").evaluateAll((all) => all.map((one) => one.getAttribute("aria-label")))).toEqual(["Slack", "LinkedIn", "Notion"]);
  });

  test("are not shown while it is disconnected, and its row and its page say so", async ({ page }) => {
    const usedAt = new Date(Date.now() - 2 * 60_000).toISOString();
    await open(page, { accounts: [held("LinkedIn")], profiles: [{ ...code, usedAt, disconnected: true }, { id: "codex-cli", desktopControl: false }], grants: [grantOf("claude-code"), grantOf("codex-cli")], unreadable: ["claude-code"] });
    await expect(icon(row(page, "Codex"), "LinkedIn")).toBeVisible();
    const left = row(page, "Claude Code");
    await expect(left.getByText("Disconnected", { exact: true })).toBeVisible();
    await expect(left.getByRole("img")).toHaveCount(0);
    await expect(left.getByText("No accounts")).toHaveCount(0);
    await expect(page.getByRole("alert")).toHaveCount(0);
    await left.getByRole("link").first().click();
    await expect(page.getByText("On this device, disconnected", { exact: true })).toBeVisible();
  });

  test("say No accounts when it may use none", async ({ page }) => {
    await open(page, { accounts: [held("LinkedIn")], grants: [grantOf("claude-code", { selection: { kind: "namedAccounts" } })] });
    const code = row(page, "Claude Code");
    await expect(code.getByText("No accounts", { exact: true })).toBeVisible();
    await expect(code.getByRole("img")).toHaveCount(0);
  });

  test("of one site show one icon", async ({ page }) => {
    await open(page, { accounts: [held("LinkedIn"), held("Gmail"), held("LinkedIn", "active", 2)] });
    const icons = row(page, "Claude Code").getByRole("img");
    await expect(icons).toHaveCount(2);
    expect(await icons.evaluateAll((all) => all.map((one) => one.getAttribute("aria-label")))).toEqual(["LinkedIn", "Gmail"]);
  });

  test("show a site with one paused and one usable account in full tone without a word", async ({ page }) => {
    await open(page, { accounts: [held("LinkedIn", "paused"), held("LinkedIn", "active", 2), held("Gmail"), held("Slack", "paused")] });
    const code = row(page, "Claude Code");
    const mixed = icon(code, "LinkedIn");
    await expect(mixed).toBeVisible();
    expect(await tone(mixed)).toBe(await tone(icon(code, "Gmail")));
    expect(await tone(mixed)).not.toBe(await tone(icon(code, "Slack, paused")));
    await point(page, icon(code, "Slack, paused"));
    await expect(word(page)).toHaveText("Paused");
    await point(page, mixed);
    await expect(word(page)).toHaveCount(0);
    await settle(page);
    await expect(word(page)).toHaveCount(0);
  });

  for (const { states, says } of [
    { states: ["paused"], says: "Paused" },
    { states: ["signedOut"], says: "Signed out" },
    { states: ["checkpoint"], says: "Check needed" },
    { states: ["disconnected"], says: "Disconnected" },
    { states: ["disconnected", "paused", "signedOut"], says: "Signed out" },
    { states: ["paused", "checkpoint"], says: "Check needed" },
    { states: ["disconnected", "paused"], says: "Paused" },
  ] as const) {
    test(`that are ${states.join(" and ")} on one site show a light icon that says ${says} on hover and on focus`, async ({ page }) => {
      await open(page, { accounts: [held("Gmail"), ...states.map((state, index) => held("LinkedIn", state, index + 1))] });
      const code = row(page, "Claude Code");
      const light = icon(code, `LinkedIn, ${says.toLowerCase()}`);
      await expect(light).toBeVisible();
      expect(await tone(light)).not.toBe(await tone(icon(code, "Gmail")));
      await expect(word(page)).toHaveCount(0);
      await point(page, light);
      await expect(word(page)).toHaveText(says);
      await expect(word(page)).toBeInViewport({ ratio: 1 });
      await page.mouse.move(0, 0);
      await expect(word(page)).toHaveCount(0);
      await code.getByRole("link").first().focus();
      await page.keyboard.press(test.info().project.name.startsWith("webkit") ? "Alt+Tab" : "Tab");
      await expect(light).toBeFocused();
      await expect(word(page)).toHaveText(says);
      await light.blur();
      await expect(word(page)).toHaveCount(0);
    });
  }

  for (const [tone, name, state] of [
    ["full", "LinkedIn", "active"],
    ["light", "LinkedIn, paused", "paused"],
  ] as const) {
    test(`open the page of the assistant from a ${tone} icon`, async ({ page }) => {
      await open(page, { accounts: [held("LinkedIn", state)] });
      await point(page, icon(row(page, "Claude Code"), name));
      await page.mouse.down();
      await page.mouse.up();
      await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/assistant/claude-code");
    });
  }

  test("open the page of the assistant from a light icon while its word still slides in", async ({ page }) => {
    await open(page, { accounts: [held("LinkedIn", "paused")] });
    await page.addStyleTag({ content: "[data-slot=tooltip-content] { animation-duration: 60s !important; }" });
    const light = icon(row(page, "Claude Code"), "LinkedIn, paused");
    await point(page, light);
    await expect(word(page)).toHaveText("Paused");
    const { x, y, width } = await box(light);
    await page.mouse.click(x + width / 2, y + 2);
    await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/assistant/claude-code");
  });

  test("that cannot be read cost only their own row its icons, under the line that says so, until the next good read", async ({ page }) => {
    const profiles = [code, { id: "codex-cli", desktopControl: false }];
    await open(page, { accounts: [held("LinkedIn")], profiles, grants: profiles.map(({ id }) => grantOf(id)), unreadable: ["codex-cli"] });
    await expect(row(page, "Claude Code").getByRole("img")).toHaveCount(1);
    await expect(row(page, "Codex")).toContainText("Not used yet");
    await expect(row(page, "Codex").getByRole("img")).toHaveCount(0);
    await expect(row(page, "Codex").getByText("No accounts")).toHaveCount(0);
    await expect(page.getByRole("alert")).toContainText("Your list of assistants did not load.");
    await page.evaluate(() => void (window.ownmcpShell.unreadableGrants = []));
    await reread(page);
    await expect(row(page, "Codex").getByRole("img")).toHaveCount(1);
    await expect(page.getByRole("alert")).toHaveCount(0);
  });

  for (const read of ["account list", "client access"]) {
    test(`stay in place when the engine stops during ${read}, under the line that says so, until the next good read`, async ({ page }) => {
      await open(page, { accounts: [held("LinkedIn")] });
      const icons = row(page, "Claude Code").getByRole("img");
      await expect(icons).toHaveCount(1);
      await page.evaluate((tag) => void (window.ownmcpShell.interrupting = [tag]), read);
      await reread(page);
      await expect(page.getByRole("alert")).toContainText("OwnMCP stopped or restarted before it answered.");
      await settle(page);
      await expect(icons).toHaveCount(1);
      await page.evaluate(() => void (window.ownmcpShell.interrupting = []));
      await reread(page);
      await expect(page.getByRole("alert")).toHaveCount(0);
      await expect(icons).toHaveCount(1);
    });
  }

  test("stay in place when the engine pauses in the middle of a read", async ({ page }) => {
    await open(page, { accounts: [held("LinkedIn")] });
    const icons = row(page, "Claude Code").getByRole("img");
    await expect(icons).toHaveCount(1);
    await page.evaluate(() => void (window.ownmcpShell.holding = ["client list"]));
    await reread(page);
    await expect.poll(() => page.evaluate(() => window.ownmcpShell.held())).toBe(1);
    const refused = await page.evaluate(() => window.ownmcpShell.refused());
    await enter(page, "paused");
    await page.evaluate(() => window.ownmcpShell.release());
    await expect.poll(() => page.evaluate(() => window.ownmcpShell.refused())).toBeGreaterThan(refused);
    await expect(page.getByRole("alert")).toHaveCount(0);
    await settle(page);
    await expect(icons).toHaveCount(1);
  });
});

test.describe("the profile that a program without its own setup uses", () => {
  const usedAt = "2026-12-03T14:10:00.000Z";
  const used = { usedAt, answeredAt: usedAt };
  const unused = { id: "default", desktopControl: true };

  test("has no row before its first use and appears with it", async ({ page }) => {
    await open(page, { accounts: [held("LinkedIn")], profiles: [unused, code], grants: [grantOf("default"), grantOf("claude-code")] });
    const rows = page.locator("[data-location]").getByRole("listitem");
    await expect(row(page, "Claude Code")).toBeVisible();
    await expect(rows).toHaveCount(1);
    await page.evaluate((profiles) => void (window.ownmcpShell.profiles = profiles), [{ ...unused, usedAt }, code]);
    await reread(page);
    await expect(rows).toHaveCount(2);
  });

  test("leaves the page empty while it is alone and unused", async ({ page }) => {
    await open(page, { accounts: [held("LinkedIn")], profiles: [unused], grants: [grantOf("default")] });
    await expect(page.getByText("Connect your first assistant", { exact: true })).toBeVisible();
    await expect(page.locator("[data-location]").getByRole("listitem")).toHaveCount(0);
  });

  for (const { label, name } of [{ label: "Claude Code", name: "Claude Code" }, { name: "Assistant without a name" }]) {
    test(`shows ${name}, that it is set up by hand and its last use beside the assistant Claude Code`, async ({ page }) => {
      await open(page, { accounts: [held("LinkedIn")], profiles: [{ ...unused, ...used, ...(label === undefined ? {} : { label }) }, { ...code, ...used }], grants: [grantOf("default"), grantOf("claude-code")] });
      const rows = page.locator("[data-location]").getByRole("listitem");
      await expect(rows.first().getByText(name, { exact: true })).toBeVisible();
      await expect(rows.first().getByText(/^Set up by hand, used .+/)).toBeVisible();
      await expect(rows.first().getByRole("img", { name: "LinkedIn" })).toBeVisible();
      await expect(rows.last().getByText("Claude Code", { exact: true })).toBeVisible();
      await expect(rows.last().getByText(/^Used .+/)).toBeVisible();
      await expect(rows.last()).not.toContainText("by hand");
    });
  }

  test("opens a page where the person takes its account away", async ({ page }) => {
    await open(page, { accounts: [held("LinkedIn")], profiles: [{ ...unused, ...used }], grants: [grantOf("default")] });
    await page.getByRole("link", { name: /^Assistant without a name/ }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Assistant without a name");
    await expect(page.getByText(/^Set up by hand, used .+/)).toBeVisible();
    await page.locator("[data-location]").getByRole("link", { name: /LinkedIn/ }).click();
    await page.getByRole("combobox", { name: "Reads" }).click();
    await page.getByRole("option", { name: "Not allowed", exact: true }).click();
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("button", { name: "Save" })).toBeHidden();
    await page.goBack();
    await expect(page.locator("[data-location]").getByRole("link", { name: /LinkedIn/ })).toContainText("No access");
    await page.locator("header").getByRole("link", { name: "Assistants", exact: true }).click();
    await expect(row(page, "Assistant without a name").getByText("No accounts", { exact: true })).toBeVisible();
  });
});

test.describe("a settings folder that does not answer", () => {
  test.use({ viewport: { width: 600, height: 480 } });

  test("is named in full on the page of the assistant until it answers", async ({ page }) => {
    const folder = `/mnt/${"department-files-".repeat(8)}/codex`;
    const silent = (waits: "connect" | "undo") => [{ client: "codex-cli", registration: { state: "not_answering", waits, destination: `${folder}/config.toml` } }] as const;
    await openAssistants(page, { path: "/assistant/codex-cli", profiles: [assistant("codex-cli", { disconnected: true })], setup: silent("undo") });
    const line = page.locator("[data-part=silent]");
    await expect(line).toHaveText(`The folder of Codex's settings does not answerOwnMCP removes its entry there when ${folder} answers again.`);
    expect(await line.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
    await change(page, { setup: silent("connect") });
    await expect(line).toContainText(`OwnMCP checks the connection when ${folder} answers again.`);
    await change(page, { setup: [inSettings("codex-cli")] });
    await expect(line).toHaveCount(0);
  });
});

test.describe("the name and the logo", () => {
  const programs = [
    { id: "claude-code", label: "claude-code", name: "Claude Code", logo: "claude-code" },
    { id: "claude-desktop", label: "claude-ai", name: "Claude", logo: "claude" },
    { id: "codex-cli", label: "codex-mcp-client", name: "Codex", logo: "openai" },
    { id: "antigravity-cli", label: "antigravity-client", name: "Antigravity", logo: "antigravity" },
    { id: "antigravity-desktop", label: "antigravity-client", name: "Antigravity", logo: "antigravity" },
    { id: "grok-build", label: "grok-build", name: "Grok Build", logo: "grok" },
    { id: "grok-terminal", label: "grok", name: "Grok Build", logo: "grok" },
    { id: "work", label: "Work app", name: "Work app", logo: "assistant" },
    { id: "nightly-job", name: "nightly-job", logo: "assistant" },
  ];

  for (const { id, name, logo, ...rest } of programs) {
    test(`of ${id} are ${name} and ${logo}.svg in the list, on its page and on the page of a site`, async ({ page }) => {
      const path = pathIn(await file(logo));
      await open(page, { accounts: [held("LinkedIn")], profiles: [{ id, ...rest, desktopControl: false }], grants: [grantOf(id)] });
      await expect(row(page, name)).toBeVisible();
      expect(await drawn(row(page, name))).toContain(path);
      await page.getByRole("link", { name: new RegExp(`^${name}`) }).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(name);
      const identity = page.locator("[data-location]").getByText(name, { exact: true });
      await expect(identity).toBeVisible();
      expect(await drawn(page.locator("[data-location]"))).toContain(path);
      await page.locator("[data-location]").getByRole("link", { name: /LinkedIn/ }).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("LinkedIn");
      await expect(page).toHaveTitle(`${name} / LinkedIn`);
    });
  }

  test("the header leads from the page of a site back to its assistant and to the list", async ({ page }) => {
    await open(page, { accounts: [held("LinkedIn")], profiles: [{ id: "claude-code", label: "claude-code", desktopControl: false }], grants: [grantOf("claude-code")] });
    const back = page.locator("header").getByRole("link");
    const heading = page.getByRole("heading", { level: 1 });
    await row(page, "Claude Code").click();
    await expect(heading).toHaveText("Claude Code");
    await expect(back).toHaveText(["Assistants"]);
    await page.locator("[data-location]").getByRole("link", { name: /LinkedIn/ }).click();
    await expect(heading).toHaveText("LinkedIn");
    await expect(back).toHaveText(["Assistants", "Claude Code"]);
    await back.nth(1).click();
    await expect(heading).toHaveText("Claude Code");
    await back.click();
    await expect(heading).toHaveText("Assistants");
    await expect(back).toHaveCount(0);
  });

  test("an empty page shows the logos of the assistants that OwnMCP can connect", async ({ page }) => {
    await open(page, { accounts: [], profiles: [] });
    await expect(page.getByText("Connect your first assistant", { exact: true })).toBeVisible();
    const logos = await page.locator("[data-location] [data-slot=integration-logo]").evaluateAll((all) => all.map((logo) => decodeURIComponent(getComputedStyle(logo).maskImage)));
    expect(logos).toEqual([expect.stringContaining(pathIn(await file("claude-code"))), expect.stringContaining(pathIn(await file("openai"))), expect.stringContaining(pathIn(await file("antigravity")))]);
  });
});
