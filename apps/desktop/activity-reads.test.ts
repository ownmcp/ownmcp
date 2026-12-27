import { afterEach, describe, expect, test } from "bun:test";
import { Channel } from "@tauri-apps/api/core";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { Effect } from "effect";
import { activityCopy } from "./src/effect/activity-copy.ts";
import { readActivity } from "./src/effect/activity-reads.ts";
import { confirmAccounts } from "./src/lib/drafts.ts";

const before = Object.getOwnPropertyDescriptor(globalThis, "window");

const everyAccount = Object.assign(new Set<string>(), { has: () => true });

afterEach(() => {
  confirmAccounts({ listed: everyAccount, connected: everyAccount });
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

const read = async () => {
  engineAnswers({
    "activity writes": { writes: [write("write-owner", { entry: "owner" }), write("write-first", { entry: "tailscale", ...first }), write("write-second", { entry: "tailscale", ...second }), write("write-unknown", { entry: "unknown" })], cursor: null },
    "activity list": { changes: [limit], cursor: null },
    "activity device": { attempts: [grant, turned, removed] },
    "account list": { accounts: [{ selector: "alex", label: "alex", integration: "linkedin", executionPlacement: "device", integrationInstalled: true, state: "active" }] },
    "client list": { profiles: [], registrations: [] },
    "integration list": { integrations: [] },
    "limit show": { account: "alex", limits: [] },
  });
  const known = await Effect.runPromise(readActivity({ depths: {}, further: null, only: null }));
  return { known, rows: Object.values(known.sources).flatMap(({ entries }) => entries) };
};

describe("the activity of a registration", () => {
  test("is one unnamed assistant for each registration, apart from the owner and from a writer nobody knows", async () => {
    const { known, rows } = await read();
    const seen = [...new Set(rows.map(({ caller }) => caller))].map((caller) => ({ heading: known.callers[caller]?.name ?? activityCopy.you, entries: rows.filter((row) => row.caller === caller).map(({ id }) => id) }));
    const { heading } = activityCopy.unnamedAssistant;
    expect({ seen, unread: known.unread }).toEqual({
      seen: [
        { heading: activityCopy.you, entries: ["write-owner", turned.id, removed.id] },
        { heading, entries: ["write-first", "limit-first"] },
        { heading, entries: ["write-second", "grant-second"] },
        { heading, entries: ["write-unknown"] },
      ],
      unread: [],
    });
  });

  test("tells of a change to its access, of its switch and of its removal as those of an assistant", async () => {
    const { rows } = await read();
    expect([grant, turned, removed].map((attempt) => rows.find(({ id }) => id === attempt.id)).map((row) => [row?.kind, row?.sentence])).toEqual([
      ["assistant", "Changed what an assistant can use"],
      ["device", "Turned off “Change OwnMCP settings” for an assistant"],
      ["assistant", "Removed an assistant"],
    ]);
  });
});
