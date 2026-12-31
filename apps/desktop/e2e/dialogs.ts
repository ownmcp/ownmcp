import type { Page } from "@playwright/test";
import type { ClassResult, FilesHeld } from "@ownmcp.dev/contracts/account-data";
import { account, enroll, heldReplies, release, set } from "./accounts.ts";
import { added, assistant, foundHere, inSettings, openAssistants, openDialog } from "./assistants.ts";
import { expect, running } from "./fixture.ts";
import type { MockedShell } from "./ipc.ts";
import { inState, setRoute } from "./network.ts";
import { codex, idOf, open as openRegistrations, pathOf, remoteClaude } from "./registrations.ts";

type Step = { readonly name: string; readonly leave: string; readonly tells?: "alert"; readonly go: (page: Page) => Promise<unknown> };

export type Journey = { readonly name: string; readonly moves?: true; readonly steps: readonly [Step, ...ReadonlyArray<Step>] };

const dialogOf = (page: Page) => page.getByRole("dialog");

export const footerOf = (page: Page) => dialogOf(page).locator("[data-slot=dialog-footer]");

const shows = (page: Page, name: string) => expect(footerOf(page).getByRole("button", { name, exact: true })).toBeVisible();

const press = (page: Page, name: string) => footerOf(page).getByRole("button", { name, exact: true }).click();

type Next = Partial<Pick<MockedShell, "connects" | "holding">>;

const change = (page: Page, next: Next) => page.evaluate((next) => void Object.assign(window.ownmcpShell, next), next);

const answer = async (page: Page, next: Next = {}) => {
  await expect.poll(() => heldReplies(page)).toBe(1);
  await change(page, next);
  await release(page);
};

const onAccount = async (page: Page, state: "active" | "disconnected" | "deleting", change: Parameters<typeof set>[1] = {}) => {
  await page.goto("/accounts/linkedin-1");
  await set(page, change);
  await enroll(page, [account("linkedin-1", "alex-morgan", "linkedin", state)]);
  await running(page);
};

const fromMenu = async (page: Page, entry: string) => {
  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: entry, exact: true }).click();
};

const folder = "/home/alex/OwnMCP/linkedin-1";

const erased: ReadonlyArray<ClassResult> = [{ name: "browser", result: "erased" }, { name: "mirror", result: "erased" }];

const folderHeld: FilesHeld = { held: "folder", folder, files: 214, bytes: 1_840_000_000 };

const fileHeld: FilesHeld = { held: "file", name: "Contract draft.pdf", folder, files: 3, bytes: 7_000_000 };

const spent = { state: "missing", canRenew: true, restartFirst: false } as const;

const byHand = {
  state: "client_managed",
  destination: "/home/alex/.claude.json",
  reason: "shared_file",
  step: { kind: "remove", key: "mcpServers.ownmcp", command: ["claude", "mcp", "remove", "ownmcp", "--scope", "user"], after: "Quit Claude Code, then start it again." },
} as const;

const sharedWithCodex = { refused: { _tag: "InputInvalid", details: [{ origin: "core", text: "Another assistant uses the same profile." }], paths: ["/others"], alsoEnds: ["codex-cli"] } } as const;

const disconnect = async (page: Page, undoes: MockedShell["undoes"]) => {
  await openAssistants(page, { profiles: [assistant("claude-code")], setup: [inSettings("claude-code")], path: "/assistant/claude-code", undoes, holding: ["client undo"] });
  await page.locator("header").getByRole("button", { name: "Disconnect", exact: true }).click();
};

export const journeys: ReadonlyArray<Journey> = [
  {
    name: "Remove this account",
    steps: [{ name: "question", leave: "Cancel", go: async (page) => (await onAccount(page, "active"), await fromMenu(page, "Remove account")) }],
  },
  {
    name: "Delete the data of an account",
    steps: [
      {
        name: "looks for files",
        leave: "Cancel",
        go: async (page) => {
          await onAccount(page, "disconnected", { files: { folder, files: 214, bytes: 1_840_000_000, others: "none", choice: null, deletion: null }, holding: ["account files"] });
          await fromMenu(page, "Delete data on this device");
        },
      },
      { name: "shows the files", leave: "Cancel", go: async (page) => (await answer(page), await expect(dialogOf(page)).toContainText("214 saved files")) },
    ],
  },
  {
    name: "Files that are not deleted yet",
    moves: true,
    steps: [
      {
        name: "a folder out of reach",
        leave: "Delete without the files",
        go: async (page) => {
          await onAccount(page, "deleting", { files: { folder, files: 214, bytes: 1_840_000_000, others: "none", choice: "delete", deletion: folderHeld }, deletion: { state: "deleting", classes: erased, files: folderHeld } });
          await page.locator("[data-part=use]").getByRole("button", { name: "Show files", exact: true }).click();
        },
      },
      { name: "without the files", leave: "Keep waiting", go: (page) => press(page, "Delete without the files") },
    ],
  },
  {
    name: "Disconnect an assistant",
    steps: [
      { name: "question", leave: "Cancel", go: (page) => disconnect(page, { state: "removed", destination: "/home/alex/.claude.json" }) },
      { name: "disconnecting", leave: "Close", go: (page) => press(page, "Disconnect") },
      { name: "done", leave: "Done", go: (page) => answer(page) },
    ],
  },
  {
    name: "Disconnect an assistant with a step by hand",
    steps: [
      { name: "question", leave: "Cancel", go: (page) => disconnect(page, byHand) },
      { name: "disconnecting", leave: "Close", go: (page) => press(page, "Disconnect") },
      { name: "step by hand", leave: "Done", go: (page) => answer(page) },
    ],
  },
  {
    name: "Disconnect an assistant that shares its profile",
    steps: [
      { name: "question", leave: "Cancel", go: (page) => disconnect(page, sharedWithCodex) },
      { name: "disconnecting", leave: "Close", go: (page) => press(page, "Disconnect") },
      { name: "second question", leave: "Cancel", go: (page) => answer(page) },
    ],
  },
  {
    name: "Remove an assistant that signed in",
    steps: [
      {
        name: "question",
        leave: "Cancel",
        go: async (page) => {
          const { remove } = await openRegistrations(page, [remoteClaude], { path: pathOf("claude"), ticks: true, keptRegistrations: { [remoteClaude.clientId]: { _tag: "NotSaved" } }, holding: ["client remove"] });
          await remove.click();
        },
      },
      { name: "removing", leave: "Close", go: (page) => press(page, "Remove") },
      { name: "failed", leave: "Cancel", tells: "alert", go: (page) => answer(page) },
    ],
  },
  {
    name: "Remove older sign-ins",
    steps: [
      {
        name: "question",
        leave: "Cancel",
        go: async (page) => {
          await openRegistrations(page, codex, { keptRegistrations: { [idOf("codex3")]: { _tag: "StoreLocked", keyringLocked: true } }, holding: ["client remove"] });
          await page.getByRole("button", { name: "Remove older sign-ins named Codex", exact: true }).click();
        },
      },
      { name: "removing", leave: "Close", go: (page) => press(page, "Remove 1 sign-in") },
      { name: "failed", leave: "Cancel", tells: "alert", go: (page) => answer(page) },
    ],
  },
  {
    name: "Start without a file",
    steps: [
      {
        name: "question",
        leave: "Cancel",
        go: async (page) => {
          await page.goto("/accounts/linkedin-1");
          await enroll(page, [account("linkedin-1", "alex-morgan", "linkedin", "active")]);
          await set(page, { stores: (["journal", "settings", "accounts", "account_list"] as const).map((store) => ({ store, state: "ready" as const, restartFirst: false, canRenew: false, reason: null, renewedAt: null, ...(store === "journal" ? spent : {}) })) });
          await running(page);
          await page.getByRole("button", { name: "Start without it", exact: true }).click();
        },
      },
    ],
  },
  {
    name: "Connect an assistant that shares its profile",
    steps: [
      {
        name: "question",
        leave: "Cancel",
        go: async (page) => {
          const { connect } = await openDialog(page, { connects: { refused: { _tag: "InputInvalid", details: [{ origin: "core", text: "This profile is disconnected." }], paths: ["/others"], profile: { id: "claude-code", returning: ["codex-cli"], unread: [] } } } });
          await connect("Claude Code").click();
        },
      },
      { name: "connecting", leave: "Cancel", go: async (page) => (await change(page, { connects: { ...added, alsoConnected: ["codex-cli"] }, holding: ["client connect"] }), await press(page, "Connect"), await shows(page, "Connecting")) },
      { name: "added", leave: "Done", go: (page) => answer(page) },
    ],
  },
  {
    name: "Set up on another computer",
    steps: [
      {
        name: "network starts",
        leave: "Cancel",
        go: async (page) => {
          const { setUp } = await openDialog(page, { found: foundHere("codex-cli"), route: { shown: inState("starting"), unread: null, turned: null } });
          await setUp.click();
        },
      },
      { name: "network is ready", leave: "Cancel", go: async (page) => (await setRoute(page, { shown: inState("ready") }), await shows(page, "Copy")) },
      { name: "without a browser", leave: "Cancel", go: (page) => dialogOf(page).getByRole("checkbox", { name: "That computer has no browser", exact: true }).check() },
    ],
  },
];
