import { describe, expect, test } from "bun:test";
import type { Disconnected } from "@ownmcp.dev/actions/clients";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import type { Disconnection } from "./assistant-disconnect-run.ts";
import { screenOf } from "./assistant-disconnect-screen.ts";

const failed: Disconnected = { state: "entry_left", reason: "failed" };

const shared: CatalogError = { _tag: "InputInvalid", details: [{ origin: "core", text: "" }], paths: ["/others"], alsoEnds: ["codex-cli"] };

const wrong: CatalogError = { _tag: "InputInvalid", details: [{ origin: "core", text: "" }], paths: ["/client"] };

const running = { step: "disconnecting", client: "claude-code", confirmed: null, before: null, late: false } as const;

const stopped = { step: "stopped", client: "claude-code", confirmed: null, before: null } as const;

describe("the dialog of a disconnect", () => {
  const cases: ReadonlyArray<readonly [string, Disconnection | null, object]> = [
    ["asks first", null, { kind: "ask", running: false, failure: null }],
    ["keeps the question while it runs", { ...running, late: true }, { kind: "ask", running: true, late: true }],
    ["asks a second time with the others of the refusal", { ...stopped, error: shared }, { kind: "others", others: ["codex-cli"], running: false, failure: null }],
    ["keeps the names after the second yes", { ...running, confirmed: ["codex-cli"] }, { kind: "others", others: ["codex-cli"], running: true }],
    ["shows another wrong value as a failure", { ...stopped, error: wrong }, { kind: "ask", failure: { error: wrong, others: [] } }],
    ["keeps the last answer while it tries again", { ...running, before: failed }, { kind: "ended", result: failed, running: true }],
    ["keeps the last answer beside the failure of the next try", { ...stopped, before: failed, error: { _tag: "EngineStopped" } }, { kind: "ended", result: failed, failure: { error: { _tag: "EngineStopped" }, others: [] } }],
    ["names the confirmed ones beside a lost answer", { ...stopped, confirmed: ["codex-cli"], error: { _tag: "OutcomeUnknown" } }, { kind: "ask", failure: { error: { _tag: "OutcomeUnknown" }, others: ["codex-cli"] } }],
    ["shows the answer", { step: "answered", client: "claude-code", result: failed }, { kind: "ended", result: failed, running: false }],
  ];

  test.each(cases)("%s", (_, disconnection, screen) => {
    expect(screenOf(disconnection)).toMatchObject(screen);
  });
});
