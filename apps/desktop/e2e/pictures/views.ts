import type { Page } from "@playwright/test";
import { account } from "../accounts.ts";
import { allowed, assistant, foundHere, inSettings, withoutEntry } from "../assistants.ts";
import type { MockedShell } from "../ipc.ts";
import { schedules } from "../schedules.ts";

export type View = {
  readonly path: string;
  readonly shows: string;
  readonly accounts: MockedShell["access"]["accounts"];
  readonly change?: Partial<Pick<MockedShell, "activity" | "found" | "grants" | "profiles" | "schedule" | "setup">>;
  readonly go?: (page: Page) => Promise<unknown>;
};

export const now = new Date("2026-12-24T10:30:00+01:00");

const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString();

const accounts = [account("alex", "alex-morgan", "linkedin", "active")];

const used = (minutes: number) => ({ usedAt: ago(minutes), answeredAt: ago(minutes) });

const clients = {
  profiles: [assistant("claude-code", used(4)), assistant("codex-cli", used(190))],
  found: foundHere("claude-code", "codex-cli"),
  setup: [inSettings("claude-code"), inSettings("codex-cli")],
  grants: allowed("claude-code", "codex-cli"),
};

const by = { entry: "stdio", profile: "claude-code" } as const;

const activity: MockedShell["activity"] = {
  writes: [{ attemptId: "w-1", tool: "send_message", account: "alex", integration: "linkedin", by, at: ago(8), settledAt: ago(8), state: "committed" }],
  changes: { alex: [{ change: "c-1", account: "alex", before: "r-1", after: "r-2", at: ago(22), by: { kind: "owner" }, reverses: null, setting: "limit", action: "set", key: "class", name: "message", history: "retained", values: { before: 20, after: 10 }, isHead: true }] },
  device: [{ id: "d-1", at: ago(70), by: { kind: "owner", face: "interface" }, action: "account pause", target: "alex", outcome: { kind: "returned", state: "paused" } }],
  journalSince: null,
  refused: {},
  restores: [],
};

const press = (page: Page, name: string) => page.getByRole("button", { name, exact: true }).last().click();

const signsIn = async (page: Page) => {
  await press(page, "Add account");
  await press(page, "Connect");
  await page.getByRole("dialog").getByText("Opening LinkedIn", { exact: true }).waitFor();
  await page.evaluate(() => window.ownmcpShell.moveSignIn({ state: "waiting", finish: "automatic" }));
};

export const views = {
  accounts: { path: "/accounts", shows: "alex-morgan", accounts },
  account: { path: "/accounts/alex", shows: "Only act at these times", accounts, change: { schedule: schedules.open } },
  "sign-in": { path: "/accounts", shows: "Finish signing in to LinkedIn", accounts: [], go: signsIn },
  assistants: { path: "/assistants", shows: "Codex", accounts, change: clients },
  assistant: { path: "/assistant/claude-code", shows: "New accounts", accounts, change: clients },
  "assistant-site": { path: "/assistant/claude-code/linkedin", shows: "Send message", accounts, change: clients },
  connect: { path: "/assistants", shows: "Connect an assistant", accounts, change: { ...clients, profiles: [], setup: [withoutEntry("claude-code"), withoutEntry("codex-cli")] }, go: (page) => press(page, "Connect assistant") },
  activity: { path: "/activity", shows: "Restore", accounts, change: { ...clients, activity } },
  settings: { path: "/settings", shows: "Open at login", accounts },
} satisfies Readonly<Record<string, View>>;
