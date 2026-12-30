import type { Page } from "@playwright/test";
import type { Detected, Setup } from "@ownmcp.dev/actions/clients";
import { closeSlowly, enroll, reread, sites } from "./accounts.ts";
import { expect, running } from "./fixture.ts";
import type { MockedShell } from "./ipc.ts";

export type Client = Detected["client"];

type Assistants = Partial<Pick<MockedShell, "profiles" | "registrations" | "registrationsUnread" | "keptRegistrations" | "stores" | "found" | "setup" | "connects" | "undoes" | "opensClaude" | "holding" | "grants" | "interrupting" | "route">>;

export const foundHere = (...clients: ReadonlyArray<Client>): ReadonlyArray<Detected> => clients.map((client) => ({ client, status: "found", signal: "executable" }));

export const inSettings = (client: Client, profile: string = client): Setup["clients"][number] => ({ client, registration: { state: "valid", profile } });

export const withoutEntry = (client: Client): Setup["clients"][number] => ({ client, registration: { state: "absent" } });

export const elsewhere = (client: Client, profile: string = client): Setup["clients"][number] => ({
  client,
  registration: { state: "other_installation", profile, step: { kind: "add", key: "mcpServers.ownmcp.args", entry: "[]", after: "Quit Claude Code, then start it again." } },
});

export const added = { state: "applied", receipt: "0190f3a0-0000-7000-8000-000000000001", destination: "/home/alex/.claude.json", readiness: "unverified", next: "Quit Claude Code, then start it again." } as const;

export const assistant = (id: Client, change: Partial<MockedShell["profiles"][number]> = {}): MockedShell["profiles"][number] => ({ id, programs: [id], desktopControl: true, ...change });

export const allowed = (...ids: ReadonlyArray<Client>): MockedShell["grants"] =>
  Object.fromEntries(ids.map((profile) => [profile, { principal: { entry: "stdio", profile }, selection: { kind: "allAccounts", defaultLevel: "readWrite" }, newTools: "level", known: [], entries: [] } as const]));

export const change = async (page: Page, next: Assistants) => {
  await page.evaluate((next) => void Object.assign(window.ownmcpShell, next), next);
  await reread(page);
};

export const alex = [{ selector: "linkedin-1", label: "alex-morgan", integration: "linkedin", state: "active" }] as const;

export const openAssistants = async (page: Page, { accounts = alex, path = "/assistants", ...assistants }: Assistants & { readonly accounts?: MockedShell["access"]["accounts"]; readonly path?: string } = {}) => {
  await page.goto(path);
  await enroll(page, accounts, sites);
  await page.evaluate((next) => void Object.assign(window.ownmcpShell, next), { profiles: [], found: foundHere("claude-code", "codex-cli"), grants: allowed("claude-code", "codex-cli"), ...assistants });
  await running(page);
  const dialog = page.getByRole("dialog");
  const main = page.locator("[data-location]");
  const found = dialog.getByRole("region", { name: "Found on this device", exact: true });
  return {
    dialog,
    found,
    elsewhere: dialog.getByRole("region", { name: "On another computer", exact: true }),
    setUp: dialog.getByRole("button", { name: "Set up Claude Code on another computer", exact: true }),
    opener: page.getByRole("button", { name: "Connect assistant", exact: true }),
    listed: main.getByRole("listitem"),
    row: (name: string) => found.getByRole("listitem").filter({ has: page.getByText(name, { exact: true }) }),
    connect: (name: string) => dialog.getByRole("button", { name: `Connect ${name}`, exact: true }),
    press: (name: string) => dialog.locator("[data-slot=dialog-footer]").getByRole("button", { name, exact: true }),
  };
};

export const openDialog = async (page: Page, options: Parameters<typeof openAssistants>[1] = {}) => {
  const shown = await openAssistants(page, options);
  await shown.opener.click();
  await expect(shown.dialog).toHaveAccessibleName("Connect an assistant");
  return shown;
};

export const undoRequests = (page: Page) => page.evaluate(() => window.ownmcpShell.undoRequests);

export const requests = (page: Page) => page.evaluate(() => window.ownmcpShell.connectRequests);

export { closeSlowly };
