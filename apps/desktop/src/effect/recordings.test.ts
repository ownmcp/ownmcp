import { describe, expect, test } from "bun:test";
import { OwnerRecording } from "@ownmcp.dev/contracts/recording";
import { Schema } from "effect";
import { linesOf, recordedOf, resultText, rowText } from "./recordings.ts";

const at = (day: number, hour: number, minute: number, second = 0) => new Date(2027, 0, day, hour, minute, second).getTime();

const now = at(3, 15, 0);

const assistants = { profiles: [{ id: "claude-code", label: "Claude Code" }], registrations: [{ clientId: "p".repeat(22), name: "Pocket" }] };

const shown = (change: object, began = at(3, 13, 52)) =>
  recordedOf(
    Schema.decodeUnknownSync(OwnerRecording)({ id: "r1", owner: { account: "a1" }, website: "shop.example", assistant: { entry: "stdio", profile: "claude-code" }, tasks: ["Look up an order"], began: new Date(began).toISOString(), end: { state: "open" }, lines: 3, bytes: 11_000_000, ...change }),
    assistants,
  );

const ended = (state: object, when: number) => ({ end: { ended: new Date(when).toISOString(), ...state } });

const row = (recorded: ReturnType<typeof shown>) => Object.values(rowText(recorded, now)).join("");

describe("a recording", () => {
  test("names its tasks in one line, and only the first one keeps its capital letter", () => {
    expect(shown({ tasks: ["Look up an order", "Download an invoice"] }).task).toBe("Look up an order, download an invoice");
  });

  test("tells its day by the calendar, and a running one tells since when", () => {
    const done = (began: number) => row(shown(ended({ state: "done" }, began + 1000), began));
    expect([row(shown({})), row(shown({}, at(2, 23, 50))), done(at(3, 0, 1)), done(at(2, 16, 5)), done(at(1, 9, 15))]).toEqual(["Recording since 13:52", "Recording since yesterday at 23:50", "Done, today at 00:01", "Done, yesterday at 16:05", "Done, 1 January at 09:15"]);
  });

  test("tells its length in seconds below one minute, and in minutes from there on", () => {
    const began = at(3, 13, 52);
    const after = (state: object, span: number) => resultText(shown(ended(state, began + span)), now);
    expect([after({ state: "done" }, 37 * 60_000), after({ state: "notDone" }, 42_000), after({ state: "interrupted", cause: "stopped" }, 90_000), after({ state: "done" }, 0), resultText(shown({}), now)]).toEqual(["Done in 37 min", "Not finished after 42 s", "Not finished after 2 min", "Done in 1 s", "Recording since 13:52"]);
  });

  test("quotes the reason of an assistant, says its own reason without quotes, and stays silent about a cause from a later version", () => {
    const why = (state: object) => shown(ended(state, at(3, 14, 0))).reason;
    expect([why({ state: "notDone", reason: "The page has no invoice." }), why({ state: "notDone" }), why({ state: "interrupted", cause: "stopped" }), why({ state: "interrupted", cause: "accountPaused" }), why({ state: "interrupted", cause: "laterCause" })]).toEqual(["“The page has no invoice.”", null, "OwnMCP stopped.", "This account was paused.", null]);
  });

  test("lists its start, its last step and its end, and a running one has no end", () => {
    const last = { at: new Date(at(3, 14, 28)).toISOString(), action: "click", name: "Download invoice" };
    const lines = (recorded: ReturnType<typeof shown>) => linesOf(recorded, now).map(({ time, text, end }) => [time, text, end]);
    expect([lines(shown({ last, ...ended({ state: "done" }, at(3, 14, 29)) })), lines(shown({}))]).toEqual([
      [["13:52", "Started by Claude Code", "Today"], ["14:28", "Pressed “Download invoice”", null], ["14:29", "Ended", null]],
      [["13:52", "Started by Claude Code", "Today"]],
    ]);
  });

  test("names a step without its element, and never an address", () => {
    const step = (last: object) => shown({ last: { at: new Date(now).toISOString(), ...last } }).last?.text;
    expect([step({ action: "click" }), step({ action: "type", name: "Search" }), step({ action: "type" }), step({ action: "press" }), step({ action: "navigate" }), step({ action: "laterAction" })]).toEqual(["Pressed a button", "Typed in “Search”", "Typed in a field", "Pressed a key", "Opened a page", "Took a step"]);
  });

  test("names an assistant on the private network by the name it gave itself, in quotation marks", () => {
    const by = (clientId: string) => shown({ assistant: { entry: "tailscale", issuer: "https://desk.tail1234.ts.net", clientId } }).assistant;
    expect([by("p".repeat(22)), by("q".repeat(22)), shown({ assistant: { entry: "unknown" } }).assistant]).toEqual(["“Pocket”", "an assistant", "an assistant"]);
  });
});
