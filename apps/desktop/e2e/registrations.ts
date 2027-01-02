import type { Page } from "@playwright/test";
import { assistant, inSettings, openAssistants } from "./assistants.ts";
import type { MockedShell } from "./ipc.ts";

export type Registered = MockedShell["registrations"][number];

export const now = "2026-12-28T14:32:00.000Z";

export const at = (ago: { readonly days?: number; readonly hours?: number; readonly minutes?: number }) => new Date(Date.parse(now) - (((ago.days ?? 0) * 24 + (ago.hours ?? 0)) * 60 + (ago.minutes ?? 0)) * 60_000).toISOString();

export const idOf = (key: string) => key.padEnd(22, "0");

export const registered = (key: string, name: string, { signedInAt = at({ days: 25 }), ...change }: Partial<Omit<Registered, "signedInAt">> & { readonly signedInAt?: string | null } = {}): Registered => ({
  issuer: "https://macbook-pro.tail7f3k.ts.net",
  clientId: idOf(key),
  name,
  registeredAt: signedInAt ?? at({ days: 25 }),
  ...(signedInAt === null ? {} : { signedInAt }),
  desktopControl: false, recording: true,
  ...change,
});

export const remoteClaude = registered("claude", "Claude Code (ownmcp)", { signedInAt: "2026-12-03T18:12:00.000Z", usedAt: at({ minutes: 12 }) });

export const codex = [
  registered("codex1", "Codex", { signedInAt: "2026-12-28T13:02:00.000Z", usedAt: "2026-12-28T13:05:00.000Z" }),
  registered("codex2", "Codex", { signedInAt: "2026-12-11T09:40:00.000Z" }),
  registered("codex3", "Codex", { signedInAt: "2026-11-02T10:15:00.000Z", usedAt: "2026-11-14T17:20:00.000Z", endsAt: "2026-12-14T17:20:00.000Z" }),
];

const local = assistant("claude-code", { usedAt: at({ minutes: 2 }), answeredAt: at({ minutes: 2 }) });

export const pathOf = (key: string, site = "") => `/assistants/${idOf(key)}${site}`;

export const open = async (page: Page, registrations: ReadonlyArray<Registered>, { ticks = false, seen = registrations.map(({ clientId }) => clientId), ...options }: Parameters<typeof openAssistants>[1] & { readonly ticks?: boolean; readonly seen?: ReadonlyArray<string> } = {}) => {
  await page.evaluate((seen) => localStorage.setItem("ownmcp.view", JSON.stringify({ location: "/accounts", sidebar: true, apps: {}, intents: [], seen })), seen);
  await (ticks ? page.clock.install({ time: now }) : page.clock.setFixedTime(now));
  const { dialog, listed, opener } = await openAssistants(page, { profiles: [local], setup: [inSettings("claude-code")], registrations, ...options });
  const main = page.locator("[data-location]");
  return {
    main,
    dialog,
    listed,
    opener,
    row: (name: string) => listed.filter({ has: page.getByRole("link").getByText(name, { exact: true }) }),
    link: (key: string) => main.locator(`a[href="${pathOf(key)}"]`).first(),
    loading: main.getByRole("status").filter({ hasText: "Looking for assistants on your private network. This can take a few seconds." }),
    first: main.getByText("Connect your first assistant", { exact: true }),
    remove: page.locator("header").getByRole("button", { name: "Remove", exact: true }),
    press: (name: string | RegExp) => dialog.locator("[data-slot=dialog-footer]").getByRole("button", { name, exact: true }),
  };
};

export const removals = (page: Page) => page.evaluate(() => window.ownmcpShell.removals);
