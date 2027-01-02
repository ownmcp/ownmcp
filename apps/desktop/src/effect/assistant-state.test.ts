import { describe, expect, test } from "bun:test";
import type { Registration } from "@ownmcp.dev/actions/clients";
import { Unlisted } from "@ownmcp.dev/contracts/unlisted";
import { DateTime } from "effect";
import { clientOf, isListed, type ListedProfile, type Standing, standingOf, useLine, wayBack } from "./assistant-state.ts";

const now = Date.UTC(2026, 11, 26, 12);

const ago = (minutes: number) => DateTime.makeUnsafe(now - minutes * 60_000);

const step = { kind: "add", key: "mcpServers.ownmcp", after: "" } as const;

const claude = (change: Partial<ListedProfile> = {}): ListedProfile => ({ id: "claude-code", programs: ["claude-code"], desktopControl: true, recording: true, ...change });

const called = { usedAt: ago(3) };

const read = { usedAt: ago(3), answeredAt: ago(5) };

const valid: Registration = { state: "valid", profile: "claude-code" };

const absent: Registration = { state: "absent" };

const moved: Registration = { state: "other_installation", profile: "claude-code", step };

describe("what the list says about an assistant", () => {
  const cases: ReadonlyArray<readonly [string, ListedProfile, Registration, Standing, string | null]> = [
    ["has its entry and never called", claude(), valid, "waiting", "Waiting for Claude Code to reopen"],
    ["called and read no account", claude(called), valid, "unused", "Not used yet"],
    ["read an account", claude(read), valid, "used", "Used 5 minutes ago"],
    ["looks for another installation", claude(read), moved, "needsSetup", "Used 5 minutes ago"],
    ["is too old", claude(), { state: "needs_version_after", build: "2.0.25", profile: "claude-code" }, "tooOld", "Its terminal version is too old for OwnMCP"],
    ["is disconnected and keeps its entry", claude({ ...read, disconnected: true }), valid, "disconnected", "Disconnected"],
    ["is disconnected and looks for another installation", claude({ disconnected: true }), moved, "disconnected", "Disconnected"],
    ["is disconnected and has no entry", claude({ ...read, disconnected: true }), absent, "gone", null],
    ["has no entry and never called", claude(), absent, "gone", null],
    ["lost its entry and read an account before", claude(read), absent, "used", "Used 5 minutes ago"],
    ["has an entry that a person changed", claude(), { state: "changed" }, "unused", "Not used yet"],
    ["has settings that cannot be read", claude(), { state: "unknown" }, "unused", "Not used yet"],
    ["moved to another profile", claude({ id: "work" }), valid, "unused", "Not used yet"],
  ];

  test.each(cases)("that %s", (_, profile, registration, standing, line) => {
    const seen = standingOf(profile, [{ client: "claude-code", registration }]);
    expect({ seen, line: isListed(profile, seen) ? useLine(profile, seen, now, null) : null }).toEqual({ seen: standing, line });
  });

  test("the page of a disconnected assistant whose entry is gone still says that it is disconnected", () => {
    const profile = claude({ ...read, disconnected: true });
    expect(useLine(profile, standingOf(profile, [{ client: "claude-code", registration: absent }]), now, "On this device")).toBe("On this device, disconnected");
  });

  test("Codex counts as connected while one of its two programs has the entry", () => {
    const codex: ListedProfile = { id: "codex-cli", programs: ["codex-cli"], desktopControl: true, recording: true };
    expect(standingOf(codex, [{ client: "codex-cli", registration: absent }, { client: "codex-desktop", registration: { state: "valid", profile: "codex-cli" } }])).toBe("waiting");
  });

  test("a program that only a newer version of OwnMCP knows does not stand in for a known one", () => {
    const held = [{ client: Unlisted.make("newer-program"), registration: valid }];
    expect([clientOf(claude(), held), clientOf(claude({ id: "work", programs: [] }), [{ client: Unlisted.make("newer-program"), registration: { state: "valid", profile: "work" } }])]).toEqual(["claude-code", null]);
  });

  test("a profile that no assistant got counts from its first call on, and is set up by hand", () => {
    const byHand: ListedProfile = { id: "default", desktopControl: true, recording: true };
    const lineOf = (profile: ListedProfile) => useLine(profile, standingOf(profile, [{ client: "claude-code", registration: valid }]), now, null);
    expect([isListed(byHand, "unused"), isListed({ ...byHand, ...called }, "unused"), lineOf({ ...byHand, ...read })]).toEqual([false, true, "Set up by hand, used 5 minutes ago"]);
  });
});

describe("the way back after OwnMCP ended the connection", () => {
  const ended = { connectionEndedAt: ago(1) };

  test.each([
    ["Codex in the terminal", { id: "codex-cli", desktopControl: true, recording: true }, "codex-cli", "To use OwnMCP in Codex again, start a new chat there."],
    ["Codex in ChatGPT", { id: "codex-cli", desktopControl: true, recording: true }, "codex-desktop", "To use OwnMCP in Codex again, start a new chat there."],
    ["Claude Code", claude(), "claude-code", "If OwnMCP is missing in Claude Code, quit Claude Code and open it again."],
    ["one with a name of its own", { id: "work", label: "Work", desktopControl: true, recording: true }, null, "If OwnMCP is missing in Work, quit Work and open it again."],
    ["one without a name", { id: "default", desktopControl: true, recording: true }, "codex-cli", "If OwnMCP is missing in this assistant, quit the assistant and open it again."],
  ] as const)("names the step of %s, and nothing while the connection stands", (_, profile, client, line) => {
    expect([wayBack({ ...profile, ...ended }, client), wayBack(profile, client)]).toEqual([line, null]);
  });
});
