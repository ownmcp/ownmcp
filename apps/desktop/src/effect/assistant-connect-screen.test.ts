import { describe, expect, test } from "bun:test";
import type { Detected, Registration } from "@ownmcp/actions/clients";
import { othersOn, rowsIn, type Seen } from "./assistant-connect-screen.ts";

const step = { kind: "add", key: "mcpServers.ownmcp", after: "" } as const;

const found = (...clients: ReadonlyArray<Detected["client"]>): Seen["found"] => clients.map((client) => ({ client, status: "found", signal: "executable" }));

const setup = (registrations: { readonly [client in Detected["client"]]?: Registration }): Seen["setup"] =>
  (["claude-code", "codex-cli", "codex-desktop", "grok-build"] as const).flatMap((client) => {
    const registration = registrations[client];
    return registration === undefined ? [] : [{ client, registration }];
  });

const seen = (change: Partial<Seen>): Seen => ({ found: [], profiles: [], setup: [], ...change });

const names = (rows: ReturnType<typeof rowsIn>) => rows.map(({ program, client, state }) => [program.name, client, state]);

const valid = (profile: string): Registration => ({ state: "valid", profile });

describe("the rows of the dialog", () => {
  test("keep an assistant that has its entry and whose program is not in a usual place", () => {
    expect(names(rowsIn(seen({ profiles: [{ id: "claude-code", desktopControl: true }], setup: setup({ "claude-code": valid("claude-code") }) })))).toEqual([["Claude Code", "claude-code", "connected"]]);
  });

  test("connect Codex through the ChatGPT app when only that is there", () => {
    expect([names(rowsIn(seen({ found: found("codex-desktop") }))), names(rowsIn(seen({ found: found("codex-cli", "codex-desktop") })))]).toEqual([[["Codex", "codex-desktop", "free"]], [["Codex", "codex-cli", "free"]]]);
  });

  test("offer an assistant again whose profile is gone, although its settings still name it", () => {
    expect(names(rowsIn(seen({ found: found("claude-code"), setup: setup({ "claude-code": valid("claude-code") }) })))).toEqual([["Claude Code", "claude-code", "free"]]);
  });
});

describe("the assistants that get their access back too", () => {
  const work = { id: "work", programs: ["claude-code"], desktopControl: true, disconnected: true } as const;

  const asked = { client: "claude-code", profile: null } as const;

  test("are the ones whose settings name the profile that opens, also for another installation", () => {
    const shared = setup({ "claude-code": { state: "absent" }, "codex-cli": valid("work"), "codex-desktop": valid("work"), "grok-build": { state: "other_installation", profile: "work", step } });
    expect(othersOn(seen({ profiles: [work], setup: shared }), asked)).toEqual({ names: ["Codex", "Grok Build"], more: false });
  });

  test("are named after a disconnect of both, when nothing but the profile that ended says which it was", () => {
    const codex = { ...work, programs: ["codex-cli"] };
    const ended = (change: Partial<Seen>) => othersOn(seen({ profiles: [codex], setup: setup({ "claude-code": { state: "absent" }, "codex-cli": valid("work") }), ...change }), asked);
    expect(ended({})).toEqual({ names: ["Codex"], more: false });
    expect(ended({ setup: setup({ "claude-code": { state: "unknown" }, "codex-cli": valid("work") }) })).toEqual({ names: [], more: true });
    expect(ended({ profiles: [codex, { ...codex, id: "home" }], setup: setup({ "codex-cli": valid("work"), "grok-build": valid("home") }) })).toEqual({ names: [], more: true });
  });

  test("are also the ones that the engine counts, and may be more while some settings cannot be read or were changed by hand", () => {
    const counted = { ...work, programs: ["claude-code", "codex-cli"] };
    const named = setup({ "claude-code": valid("work") });
    expect(othersOn(seen({ profiles: [counted], setup: named }), asked)).toEqual({ names: ["Codex"], more: false });
    expect(othersOn(seen({ profiles: [counted], setup: [...named, ...setup({ "codex-desktop": { state: "unknown" } })] }), asked)).toEqual({ names: ["Codex"], more: false });
    for (const state of ["unknown", "changed"] as const) expect(othersOn(seen({ profiles: [counted], setup: [...named, ...setup({ "grok-build": { state } })] }), asked)).toEqual({ names: ["Codex"], more: true });
  });

  test("are the ones of the profile that ended, not of the one that a person wrote into the settings", () => {
    const own = { ...work, id: "claude-code", programs: [] };
    const home = { id: "home", programs: ["grok-build"], desktopControl: true };
    expect(othersOn(seen({ profiles: [home, own], setup: setup({ "claude-code": valid("home"), "codex-cli": valid("claude-code"), "grok-build": valid("home") }) }), asked)).toEqual({ names: ["Codex"], more: false });
  });

  test("are none for a profile of its own, and follow the profile that the person chose", () => {
    const known = seen({ profiles: [work], setup: setup({ "claude-code": { state: "absent" }, "codex-cli": valid("codex-cli") }) });
    expect([othersOn(known, asked), othersOn(known, { ...asked, profile: "codex-cli" })]).toEqual([{ names: [], more: true }, { names: ["Codex"], more: false }]);
  });
});
