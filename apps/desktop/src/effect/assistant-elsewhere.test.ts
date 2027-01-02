import { describe, expect, test } from "bun:test";
import type { ClientRegistration } from "@ownmcp.dev/actions/registry";
import { RouteState } from "@ownmcp.dev/contracts/tailscale";
import { DateTime } from "effect";
import { elsewhereStep, elsewhereText, signedInSince } from "./assistant-elsewhere.ts";

const address = "https://studio.tail7f3k.ts.net/mcp";

const stepIn = (state: RouteState) => elsewhereStep({ on: true, state, address, captive: "unknown" }, "this device");

describe("the commands for the other computer", () => {
  test("add the address and sign in, one per line", () => {
    expect(elsewhereText(address, false)).toBe(`claude mcp add --transport http --scope user ownmcp ${address}\nclaude mcp login ownmcp`);
  });

  test("sign in without a browser on request", () => {
    expect(elsewhereText(address, true)).toEndWith("\nclaude mcp login ownmcp --no-browser");
  });
});

describe("the step for the other computer", () => {
  test("has the address in no state but ready", () => {
    expect(RouteState.literals.filter((state) => JSON.stringify(stepIn(state)).includes(address))).toEqual(["ready"]);
  });

  const titlesOf = (title: string) => RouteState.literals.filter((state) => { const step = stepIn(state); return step.kind === "closed" && step.title === title; });

  test("tells a network that is off or starts from one that needs something", () => {
    expect([titlesOf("Turn on your private network first"), titlesOf("Your private network is starting"), titlesOf("Your private network is not ready").length]).toEqual([["off", "off_unsaved", "stopping"], ["starting"], 17]);
  });
});

describe("the sign-in that the dialog reports", () => {
  const opened = 1_000_000;

  const entry = (clientId: string, seconds: number | null, change: Partial<ClientRegistration> = {}): ClientRegistration => ({
    issuer: "https://studio.tail7f3k.ts.net",
    clientId,
    name: "Codex",
    registeredAt: DateTime.makeUnsafe(0),
    ...(seconds === null ? {} : { signedInAt: DateTime.makeUnsafe(opened + seconds * 1_000) }),
    desktopControl: false, recording: true,
    ...change,
  });

  const reported = (entries: ReadonlyArray<ClientRegistration>, known: ReadonlyArray<string> | null) => signedInSince(entries, known === null ? null : new Set(known), opened)?.clientId ?? null;

  for (const [name, entries, known, id] of [
    ["is none while only earlier ones are there", [entry("a", -60)], ["a"], null],
    ["is a later sign-in of a known assistant", [entry("a", 60)], ["a"], "a"],
    ["is a new assistant, also when the clock of the device went back", [entry("a", -60), entry("b", -30)], ["a"], "b"],
    ["is one that signed in before the first read", [entry("a", -60), entry("b", 1)], null, "b"],
    ["is none on the first read of earlier ones", [entry("a", -60)], null, null],
    ["is the last of several", [entry("a", 10), entry("b", 30), entry("c", 20)], [], "b"],
    ["is none for an assistant that is signed out again", [entry("a", null)], [], null],
    ["is none for an assistant that lost its access", [entry("a", 60, { disconnected: true })], [], null],
  ] as const) {
    test(name, () => expect(reported(entries, known)).toBe(id));
  }
});
