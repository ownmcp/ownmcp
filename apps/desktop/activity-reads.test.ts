import { afterEach, describe, expect, test } from "bun:test";
import { Channel } from "@tauri-apps/api/core";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { Effect } from "effect";
import { activityCopy } from "./src/effect/activity-copy.ts";
import { readActivity } from "./src/effect/activity-reads.ts";

const before = Object.getOwnPropertyDescriptor(globalThis, "window");

afterEach(() => {
  clearMocks();
  if (before === undefined) Reflect.deleteProperty(globalThis, "window");
  else Object.defineProperty(globalThis, "window", before);
});

const engineAnswers = (answers: Readonly<Record<string, object>>) => {
  Object.defineProperty(globalThis, "window", { value: globalThis, configurable: true });
  let engine: Channel<ArrayBuffer> | undefined;
  mockIPC((command, payload) => {
    if (command === "rpc_open" && payload !== undefined && "incoming" in payload && payload.incoming instanceof Channel) engine = payload.incoming;
    if (command !== "rpc_send" || !(payload instanceof Uint8Array)) return 1;
    for (const line of new TextDecoder().decode(payload).trim().split("\n")) {
      const { _tag, id, tag } = JSON.parse(line);
      if (_tag === "Request") engine?.onmessage(new TextEncoder().encode(`${JSON.stringify({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value: answers[tag] } })}\n`).buffer);
    }
    return null;
  });
};

const issuer = "https://studio.tail1234.ts.net";

const [first, second] = [{ issuer, clientId: "A".repeat(22) }, { issuer, clientId: "B".repeat(22) }];

const at = "2026-12-24T09:00:00.000Z";

const write = (attemptId: string, by: object) => ({ attemptId, tool: "send_message", account: "alex", integration: "linkedin", by, at, settledAt: at, state: "committed" });

const limit = { change: "limit-first", account: "alex", before: "r-1", after: "r-2", at, by: { kind: "registration", ...first }, reverses: null, setting: "limit", action: "set", key: "class", name: "message", history: "retained", values: { before: 10, after: 20 }, isHead: true };

const grant = { id: "grant-second", at, by: { kind: "registration", ...second }, action: "client grant", target: { entry: "tailscale", ...first }, outcome: { kind: "saved" } };

const turned = { id: "switch-first", at, by: { kind: "owner", face: "interface" }, action: "client group", target: first.clientId, registration: true, wanted: false, outcome: { kind: "observed", value: false } };

const removed = { id: "removal-first", at, by: { kind: "owner", face: "interface" }, action: "client remove", target: { clientId: first.clientId, name: "Claude" }, outcome: { kind: "removed" } };

const pause = { id: "pause-chatgpt", at, by: { kind: "assistant", profile: "chatgpt" }, action: "account pause", target: "alex", outcome: { kind: "returned", state: "paused" } };

type Told = { readonly writes: ReadonlyArray<object>; readonly changes: ReadonlyArray<object>; readonly attempts: ReadonlyArray<object> };

const ofRegistrations: Told = {
  writes: [write("write-owner", { entry: "owner" }), write("write-first", { entry: "tailscale", ...first }), write("write-second", { entry: "tailscale", ...second }), write("write-unknown", { entry: "unknown" })],
  changes: [limit],
  attempts: [grant, turned, removed],
};

const ofAssistants: Told = {
  writes: [write("write-claude", { entry: "stdio", profile: "claude" }), write("write-chatgpt", { entry: "stdio", profile: "chatgpt" }), write("write-gone", { entry: "stdio", profile: "k3v9x2" }), write("write-app", { entry: "desktop" })],
  changes: [
    { ...limit, change: "limit-claude", by: { kind: "assistant", profile: "claude" } },
    { ...limit, change: "limit-other", by: { kind: "otherAssistant" }, isHead: false },
    { ...limit, change: "limit-owner", by: { kind: "owner" }, isHead: false },
  ],
  attempts: [pause],
};

const claude = { ...first, name: "Claude Code (ownmcp)" };

const codex = { ...second, name: "Codex" };

const read = async ({ writes, changes, attempts }: Told, { ofWrites, ofDevice }: { readonly ofWrites?: ReadonlyArray<object>; readonly ofDevice?: ReadonlyArray<object> } = {}) => {
  engineAnswers({
    "activity writes": { writes, cursor: null, ...(ofWrites === undefined ? {} : { registrations: ofWrites }) },
    "activity list": { changes, cursor: null },
    "activity device": { attempts, ...(ofDevice === undefined ? {} : { registrations: ofDevice }) },
    "account list": { accounts: [{ selector: "alex", label: "alex", integration: "linkedin", executionPlacement: "device", integrationInstalled: true, state: "active" }] },
    "client list": {
      profiles: [
        { id: "claude", label: "Claude", desktopControl: true },
        { id: "chatgpt", label: "ChatGPT", desktopControl: false },
      ],
      registrations: [],
    },
    "integration list": { integrations: [] },
    "limit show": { account: "alex", limits: [] },
  });
  const known = await Effect.runPromise(readActivity({ depths: {}, further: null, only: null }));
  const rows = Object.values(known.sources).flatMap(({ entries }) => entries);
  const seen = [...new Set(rows.map(({ caller }) => caller))].map((caller) => ({ heading: known.callers[caller]?.name ?? activityCopy.you, entries: rows.filter((row) => row.caller === caller).map(({ id }) => id) }));
  return { rows, seen, unread: known.unread };
};

describe("the activity of an assistant on this device", () => {
  test("stands under its name in all three sources, apart from the owner, from an assistant that is gone and from one without a profile", async () => {
    const { seen, unread } = await read(ofAssistants);
    expect({ seen, unread }).toEqual({
      seen: [
        { heading: "Claude", entries: ["write-claude", "limit-claude"] },
        { heading: "ChatGPT", entries: ["write-chatgpt", pause.id] },
        { heading: activityCopy.goneAssistant.heading, entries: ["write-gone"] },
        { heading: activityCopy.you, entries: ["write-app", "limit-owner"] },
        { heading: activityCopy.unnamedAssistant.heading, entries: ["limit-other"] },
      ],
      unread: [],
    });
  });
});

describe("the activity of a registration", () => {
  test.each([
    ["were never read", {}],
    ["no longer hold them", { ofWrites: [], ofDevice: [] }],
  ])("is one unnamed assistant for each registration while the names %s, apart from the owner and from a writer nobody knows", async (_, names) => {
    const { seen, unread } = await read(ofRegistrations, names);
    const { heading } = activityCopy.unnamedAssistant;
    expect({ seen, unread }).toEqual({
      seen: [
        { heading: activityCopy.you, entries: ["write-owner", turned.id, removed.id] },
        { heading, entries: ["write-first", "limit-first"] },
        { heading, entries: ["write-second", "grant-second"] },
        { heading, entries: ["write-unknown"] },
      ],
      unread: [],
    });
  });

  test.each([
    ["the sent messages", { ofWrites: [claude, codex] }],
    ["the changes on this device", { ofDevice: [claude, codex] }],
    ["both", { ofWrites: [claude], ofDevice: [codex] }],
  ])("stands under its quoted name when it comes with %s", async (_, names) => {
    const { seen, rows } = await read(ofRegistrations, names);
    expect(seen.map(({ heading }) => heading)).toEqual([activityCopy.you, "“Claude Code (ownmcp)”", "“Codex”", activityCopy.unnamedAssistant.heading]);
    expect(rows.find(({ id }) => id === grant.id)?.sentence).toBe("Changed what “Claude Code (ownmcp)” can use");
  });

  test("tells of a change to its access and of its switch as those of an assistant, and of its removal by the name it had", async () => {
    const { rows } = await read(ofRegistrations);
    expect([grant, turned, removed].map((attempt) => rows.find(({ id }) => id === attempt.id)).map((row) => [row?.kind, row?.sentence])).toEqual([
      ["assistant", "Changed what an assistant can use"],
      ["device", "Turned off “Change OwnMCP settings” for an assistant"],
      ["assistant", "Removed “Claude”"],
    ]);
  });
});
