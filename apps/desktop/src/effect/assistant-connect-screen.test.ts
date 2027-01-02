import { describe, expect, test } from "bun:test";
import type { Detected, Registration } from "@ownmcp.dev/actions/clients";
import { DateTime } from "effect";
import type { Connection } from "./assistant-connect-run.ts";
import { rowsIn, screenOf, type Seen } from "./assistant-connect-screen.ts";

const step = { kind: "add", key: "mcpServers.ownmcp", after: "" } as const;

const found = (...clients: ReadonlyArray<Detected["client"]>): Seen["found"] => clients.map((client) => ({ client, status: "found", signal: "executable" }));

const setup = (registrations: { readonly [client in Detected["client"]]?: Registration }): Seen["setup"] =>
  (["claude-code", "claude-desktop", "codex-cli", "codex-desktop", "grok-build"] as const).flatMap((client) => {
    const registration = registrations[client];
    return registration === undefined ? [] : [{ client, registration }];
  });

const seen = (change: Partial<Seen>): Seen => ({ found: [], profiles: [], setup: [], ...change });

const names = (rows: ReturnType<typeof rowsIn>) => rows.map(({ program, client, state }) => [program.name, client, state]);

const valid = (profile: string): Registration => ({ state: "valid", profile });

describe("the rows of the dialog", () => {
  test("keep an assistant that has its entry and whose program is not in a usual place", () => {
    expect(names(rowsIn(seen({ profiles: [{ id: "claude-code", desktopControl: true, recording: true }], setup: setup({ "claude-code": valid("claude-code") }) })))).toEqual([["Claude Code", "claude-code", "connected"]]);
  });

  test("connect Codex through the ChatGPT app when only that is there", () => {
    expect([names(rowsIn(seen({ found: found("codex-desktop") }))), names(rowsIn(seen({ found: found("codex-cli", "codex-desktop") })))]).toEqual([[["Codex", "codex-desktop", "free"]], [["Codex", "codex-cli", "free"]]]);
  });

  test("offer an assistant again whose profile is gone, although its settings still name it", () => {
    expect(names(rowsIn(seen({ found: found("claude-code"), setup: setup({ "claude-code": valid("claude-code") }) })))).toEqual([["Claude Code", "claude-code", "free"]]);
  });
});

describe("the answer in the dialog", () => {
  const at = 1_000_000;

  const minutes = (count: number) => DateTime.makeUnsafe(at + count * 60_000);

  const added = { state: "applied", receipt: "1", destination: "", readiness: "unverified", next: "" } as const;

  const byHand = { state: "client_managed", destination: "", reason: "existing_file", step } as const;

  const connect = (change: Partial<Extract<Connection, { readonly step: "answered" }>> = {}): Connection => ({
    step: "answered",
    client: "claude-code",
    confirmed: null,
    at,
    profile: "work",
    before: { usedAt: -1, answeredAt: -1 },
    result: added,
    handed: null,
    ...change,
  });

  const work = (change: Partial<Seen["profiles"][number]> = {}): Seen["profiles"][number] => ({ id: "work", programs: ["claude-code"], desktopControl: true, recording: true, ...change });

  const read = { usedAt: minutes(1), answeredAt: minutes(1) };

  const kind = (connection: Connection, change: Partial<Seen>, after = 1) => {
    const screen = screenOf(connection, seen(change), DateTime.toEpochMillis(minutes(after)));
    return "silent" in screen ? [screen.kind, screen.silent] : [screen.kind];
  };

  test("is the first call and the first read of the assistant that has the profile alone", () => {
    const mine = setup({ "claude-code": valid("work"), "codex-cli": valid("codex-cli") });
    expect([work(), work({ usedAt: minutes(1) }), work(read)].map((profile) => kind(connect(), { profiles: [profile], setup: mine }))).toEqual([["added", false], ["opened", false], ["read", false]]);
  });

  test("is the first call and the first read too when OwnMCP does not see the settings of the assistant", () => {
    expect([work(), work({ usedAt: minutes(1) }), work(read)].map((profile) => kind(connect({ result: byHand }), { profiles: [profile] }))).toEqual([["step"], ["opened", false], ["read", false]]);
  });

  test("stays the step while another assistant uses the profile, until the settings of this one name it", () => {
    const given = (claude: Registration) => kind(connect({ result: byHand }), { profiles: [work(read), work({ id: "claude-code" })], setup: setup({ "claude-code": claude, "codex-cli": valid("work") }) });
    expect([{ state: "absent" } as const, valid("claude-code"), valid("work")].map(given)).toEqual([["step"], ["step"], ["added", false]]);
    expect(screenOf(connect({ result: byHand }), null, at).kind).toBe("step");
  });

  test("of the Claude app stays the step until its extension names the profile, and never blames a settings folder", () => {
    const app = connect({ client: "claude-desktop", result: { ...byHand, reason: "extension" }, handed: true });
    const given = (claude: Registration, after: number) => kind(app, { profiles: [work({ programs: ["claude-desktop"] })], setup: setup({ "claude-desktop": claude }) }, after);
    expect([given({ state: "absent" }, 11), given(valid("work"), 1), given(valid("work"), 11)]).toEqual([["step"], ["added", false], ["added", false]]);
  });

  test("says nothing about a call or a read once another assistant shares the profile or may share it", () => {
    const mine = setup({ "claude-code": valid("work") });
    const shared: ReadonlyArray<readonly [Connection, Partial<Seen>]> = [
      [connect(), { profiles: [work({ ...read, programs: ["claude-code", "codex-cli"] })], setup: mine }],
      [connect(), { profiles: [work(read)], setup: setup({ "claude-code": valid("work"), "codex-desktop": valid("work") }) }],
      [connect({ confirmed: { id: "work", returning: [], unread: ["grok-build"] } }), { profiles: [work(read)], setup: mine }],
    ];
    expect(shared.map(([connection, change]) => kind(connection, change, 11))).toEqual(shared.map(() => ["added", false]));
    expect(kind(connect(), { profiles: [work({ programs: ["claude-code", "codex-cli"] })], setup: mine }, 11)).toEqual(["added", true]);
  });

  test("counts both halves of Codex as one assistant", () => {
    const both = { profiles: [work({ ...read, programs: ["codex-cli"] })], setup: setup({ "codex-cli": valid("work"), "codex-desktop": valid("work") }) };
    expect(kind(connect({ client: "codex-desktop" }), both)).toEqual(["read", false]);
  });
});
