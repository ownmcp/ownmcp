import { describe, expect, test } from "bun:test";
import type { ListedWrite } from "@ownmcp.dev/contracts/attempt";
import type { DeviceAttempt } from "@ownmcp.dev/contracts/device-activity";
import type { ActivityChange } from "@ownmcp.dev/contracts/settings";
import { DateTime } from "effect";
import { aroundName, changeTold, deviceTold, type Names, writeTold } from "./activity-copy.ts";

const names: Names = {
  site: (integration) => (integration === "linkedin" ? "LinkedIn" : null),
  siteOf: (account) => (account === "alex" ? "LinkedIn" : null),
  assistant: (profile) => (profile === "claude" ? "Claude" : "ChatGPT"),
  registration: (clientId) => (clientId === "B".repeat(22) ? "Claude Code (ownmcp)" : null),
  program: () => "Codex",
  limit: ({ key }) => (key === "class" ? { label: "Messages", window: "day" } : { label: null, window: "day" }),
};

const at = DateTime.makeUnsafe("2026-12-24T09:00:00.000Z");

const base = { change: "c-1", account: "alex", before: "r-1", after: "r-2", at, by: { kind: "owner" }, reverses: null } as const;

const limitOf = (more: object) => ({ ...base, setting: "limit", action: "set", key: "class", name: "message", history: "retained", values: { before: 10, after: 20 }, isHead: true, ...more }) as ActivityChange;

describe("a write", () => {
  const told = (state: ListedWrite["state"]) => writeTold({ tool: "send_message", integration: "linkedin", state }, names);

  test("says what happened, and only one that went through has no word", () => {
    expect((["committed", "pending", "maybe_committed"] as const).map(told).map(({ sentence, word }) => [sentence, word])).toEqual([
      ["Used “Send message” on LinkedIn", null],
      ["Using “Send message” on LinkedIn", "Running"],
      ["Used “Send message” on LinkedIn", "Unclear"],
    ]);
  });

  test("that did not happen reads the same for both of its states and names no pause", () => {
    const [unsent, rejected] = [told("not_sent"), told("rejected")];
    expect(unsent).toEqual({ sentence: "Tried “Send message” on LinkedIn", named: null, word: "Not done", result: "This did not go through, so nothing changed on LinkedIn." });
    expect(rejected).toEqual(unsent);
    expect(JSON.stringify([unsent, rejected])).not.toMatch(/paus/iu);
  });

  test("names the site once", () => {
    expect(writeTold({ tool: "example_add_note", integration: "example", state: "committed" }, { ...names, site: () => "Example" }).sentence).toBe("Used “Add note” on Example");
  });

  test("without a known site or tool still has a sentence", () => {
    expect([writeTold({ tool: "send_message", integration: null, state: "committed" }, names).sentence, writeTold({ tool: null, integration: "linkedin", state: "committed" }, names).sentence]).toEqual(["Used “Send message”", "Changed something on LinkedIn"]);
  });
});

describe("a change of a setting", () => {
  test("of a limit has its values, its restore the value it went back to, and one without kept values has neither", () => {
    const changes = [limitOf({}), limitOf({ key: "day", name: null, values: { before: 200, after: 1300 } }), limitOf({ action: "restore", values: { before: 20, after: 10 } }), limitOf({ history: "capacity", values: undefined })];
    expect(changes.map((change) => changeTold(change, names).sentence)).toEqual([
      "Changed the LinkedIn limit for Messages from 10 to 20 a day",
      "Changed the LinkedIn limit for all actions from 200 to 1,300 a day",
      "Restored the LinkedIn limit for Messages to 10 a day",
      "Changed the LinkedIn limit for Messages",
    ]);
    expect(changes.map((change) => changeTold(change, names).result)).toEqual([null, null, null, "OwnMCP did not keep the values of this change."]);
  });

  test("of the active times says which kind of change it was", () => {
    const times = (["setRule", "restore", "replace", "off"] as const).map((action) => ({ ...base, setting: "schedule", action, ruleId: null, history: "unsupported" }) as unknown as ActivityChange);
    expect(times.map((change) => changeTold(change, names).sentence)).toEqual(["Changed the active times of LinkedIn", "Restored the active times of LinkedIn", "Changed all active times of LinkedIn", "Turned off the active times of LinkedIn"]);
  });
});

describe("an action on this device", () => {
  const attempt = (more: object) => ({ id: "d-1", at, by: { kind: "owner", face: "interface" }, ...more }) as DeviceAttempt;
  const returned = (state: string) => ({ kind: "returned", state });

  test.each([
    [{ action: "account pause", target: "alex", outcome: returned("paused") }, "Paused the LinkedIn account", null],
    [{ action: "account pause", target: "alex", outcome: { kind: "failed", error: "StoreLocked" } }, "Tried to pause the LinkedIn account", "Did not finish"],
    [{ action: "account pause", target: "gone", outcome: { kind: "unknown" } }, "Tried to pause an account", "Unclear"],
    [{ action: "account label", target: "alex", outcome: returned("disconnected") }, "Renamed the LinkedIn account", null],
    [{ action: "account label", target: "gone", outcome: { kind: "failed", error: "GrantDenied" } }, "Tried to rename an account", "Did not finish"],
    [{ action: "account connect", target: { integration: "linkedin" }, outcome: returned("connected") }, "Connected the LinkedIn account", null],
    [{ action: "account connect", target: { integration: "linkedin" }, outcome: returned("waiting") }, "Started a sign-in to LinkedIn", null],
    [{ action: "account connect", by: { kind: "assistant", profile: "claude" }, target: { integration: "linkedin" }, outcome: returned("cancelled") }, "Tried to start a sign-in to LinkedIn", "Did not finish"],
    [{ action: "account connect", by: { kind: "assistant", profile: "claude" }, target: { account: "alex" }, outcome: returned("cancelled") }, "Tried to start a sign-in to LinkedIn", "Did not finish"],
    [{ action: "account connect", target: { attempt: "a-1" }, outcome: returned("cancelled") }, "Cancelled a sign-in", null],
    [{ action: "account delete-data", target: "alex", asked: ["mirror"], outcome: { ...returned("deleting"), held: ["mirror"] } }, "Tried to delete the data of the LinkedIn account", "Did not finish"],
    [{ action: "account delete", target: "alex", files: "delete", outcome: { ...returned("erased"), held: [] } }, "Deleted the data and saved files of the LinkedIn account", null],
    [{ action: "account delete", target: "alex", files: "keep", outcome: { ...returned("erased"), held: [] } }, "Deleted the data of the LinkedIn account", null],
    [{ action: "account delete", target: "alex", files: "delete", outcome: { ...returned("deleting"), held: ["files"] } }, "Tried to delete the data and saved files of the LinkedIn account", "Did not finish"],
    [{ action: "capture delete", target: "alex", outcome: returned("erased") }, "Deleted the recordings of the LinkedIn account", null],
    [{ action: "capture delete", target: null, outcome: returned("held") }, "Tried to delete the recordings of a site", "Did not finish"],
    [{ action: "client recording", target: "chatgpt", wanted: false, outcome: { kind: "observed", value: false } }, "Turned off “Record tasks on websites” for ChatGPT", null],
    [{ action: "client group", target: "chatgpt", wanted: true, outcome: { kind: "observed", value: true } }, "Turned on “Change OwnMCP settings” for ChatGPT", null],
    [{ action: "client grant", target: { entry: "desktop" }, outcome: { kind: "saved" } }, "Changed what this app can use", null],
    [{ action: "client grant", target: { entry: "stdio", profile: "chatgpt" }, outcome: { kind: "saved" } }, "Changed what ChatGPT can use", null],
    [{ action: "client group", target: "A".repeat(22), registration: true, wanted: true, outcome: { kind: "observed", value: true } }, "Turned on “Change OwnMCP settings” for an assistant", null],
    [{ action: "client group", target: "A".repeat(22), registration: true, wanted: true, outcome: { kind: "failed", error: "InputInvalid" } }, "Tried to turn on “Change OwnMCP settings” for an assistant", "Did not finish"],
    [{ action: "client remove", target: { clientId: "A".repeat(22), name: "Codex" }, outcome: { kind: "removed" } }, "Removed “Codex”", null],
    [{ action: "client remove", target: { clientId: "A".repeat(22) }, outcome: { kind: "removed" } }, "Removed an assistant", null],
    [{ action: "client remove", target: { clientId: "A".repeat(22) }, outcome: { kind: "failed", error: "InputInvalid" } }, "Tried to remove an assistant", "Did not finish"],
    [{ action: "client remove", target: { clientId: "A".repeat(22), name: "Claude" }, outcome: { kind: "unknown" } }, "Tried to remove “Claude”", "Unclear"],
    [{ action: "client group", target: "B".repeat(22), registration: true, wanted: false, outcome: { kind: "observed", value: false } }, "Turned off “Change OwnMCP settings” for “Claude Code (ownmcp)”", null],
    [{ action: "client grant", target: { entry: "tailscale", issuer: "https://studio.tail1234.ts.net", clientId: "B".repeat(22) }, outcome: { kind: "saved" } }, "Changed what “Claude Code (ownmcp)” can use", null],
    [{ action: "client grant", target: { entry: "tailscale", issuer: "https://studio.tail1234.ts.net", clientId: "A".repeat(22) }, outcome: { kind: "saved" } }, "Changed what an assistant can use", null],
    [{ action: "client connect", target: "codex-cli", profile: "codex", outcome: { ...returned("client_managed"), reason: "shared_file" } }, "Showed how to connect Codex", null],
    [{ action: "client connect", target: "codex-cli", profile: "codex", outcome: returned("unresolved") }, "Tried to connect Codex", "Unclear"],
    [{ action: "client undo", target: "codex-cli", outcome: { ...returned("client_managed"), reason: "shared_file" } }, "Disconnected Codex", null],
    [{ action: "client undo", target: "codex-cli", outcome: returned("unresolved") }, "Disconnected Codex", null],
    [{ action: "client undo", target: "codex-cli", outcome: { kind: "failed", error: "NotSaved" } }, "Tried to disconnect Codex", "Did not finish"],
    [{ action: "client undo", target: "codex-cli", outcome: { kind: "unknown" } }, "Tried to disconnect Codex", "Unclear"],
    [{ action: "storage renew", target: "journal", outcome: { kind: "renewed" } }, "Started a new record of sent messages and used limits", null],
    [{ action: "storage renew", target: "settings", outcome: { kind: "renewed" } }, "Started with new limits and active times", null],
    [{ action: "storage renew", target: "registrations", outcome: { kind: "renewed" } }, "Started a new list of assistants on your private network", null],
    [{ action: "storage renew", target: "settings", outcome: { kind: "failed", error: "StoreLocked" } }, "Tried to start with new limits and active times", "Did not finish"],
    [{ action: "settings set", target: "autostart", wanted: false, outcome: { kind: "observed", value: false } }, "Turned off “Open at login”", null],
    [{ action: "settings set", target: "updates", wanted: false, outcome: { kind: "observed", value: false } }, "Turned off “Update automatically”", null],
    [{ action: "settings set", target: "theme", wanted: true, outcome: { kind: "observed", value: true } }, "Changed a setting", null],
    [{ action: "settings set", target: "theme", wanted: true, outcome: { kind: "unknown" } }, "Tried to change a setting", "Unclear"],
    [{ action: "storage renew", target: "drafts", outcome: { kind: "renewed" } }, "Started with a new file", null],
    [{ action: "account rename" }, "Made another change", null],
    [{ action: "first sign-in", target: { clientId: "A".repeat(22), name: "Claude" }, outcome: { kind: "signed_in" } }, "Signed in over the private network", null],
    [{ action: "tailscale route", target: "private_network", wanted: true, outcome: returned("starting") }, "Turned on “Tailscale HTTPS”", null],
    [{ action: "tailscale route", target: "private_network", wanted: false, outcome: returned("off_unsaved") }, "Turned off “Tailscale HTTPS”", null],
    [{ action: "tailscale route", target: "private_network", wanted: true, outcome: { kind: "failed", error: "InputInvalid" } }, "Tried to turn on “Tailscale HTTPS”", "Did not finish"],
    [{ action: "tailscale route", target: "private_network", wanted: true, outcome: { kind: "unknown" } }, "Tried to turn on “Tailscale HTTPS”", "Unclear"],
    [{ action: "tailscale route", by: { kind: "owner", face: "command" }, target: "private_network", wanted: true, outcome: returned("starting") }, "Turned on “Tailscale HTTPS” on the command line", null],
    [{ action: "tailscale route", by: { kind: "owner", face: "command" }, target: "private_network", wanted: false, outcome: returned("off") }, "Turned off “Tailscale HTTPS” on the command line", null],
    [{ action: "tailscale route", by: { kind: "owner", face: "command" }, target: "private_network", wanted: true, outcome: { kind: "failed", error: "InputInvalid" } }, "Tried to turn on “Tailscale HTTPS” on the command line", "Did not finish"],
    [{ action: "tailscale route", by: { kind: "owner", face: null }, target: "private_network", wanted: true, outcome: returned("starting") }, "Turned on “Tailscale HTTPS”", null],
    [{ action: "storage reclaim", target: null, asked: 2, outcome: { kind: "returned", completed: 1, remaining: 1, skipped: 0 } }, "Tried to clear temporary files", "Did not finish"],
  ])("%j reads %s", (given, sentence, word) => {
    const told = deviceTold(attempt(given), names);
    expect([told.sentence, told.word]).toEqual([sentence, word]);
  });
});

describe("the name in a sentence", () => {
  test.each([
    ["Removed “Codex”", "Codex", ["Removed “", "”"]],
    ["Turned off “Change OwnMCP settings” for “Change OwnMCP settings”", "Change OwnMCP settings", ["Turned off “Change OwnMCP settings” for “", "”"]],
    ["Changed what “a” can use” can use", "a” can use", ["Changed what “", "” can use"]],
  ])("is found in %j", (sentence, named, [before, after]) => {
    expect(aroundName(sentence, named)).toEqual({ before: before ?? "", named, after: after ?? "" });
  });

  test("is absent without a name", () => {
    expect(aroundName("Removed an assistant", null)).toBeNull();
  });
});
