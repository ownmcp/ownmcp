import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Effect, Fiber } from "effect";
import type { Edit } from "../format/test/people.ts";
import { answer, assistantsOf, hello, idOf, type Input, minute, type Outcome, pat, reached, type Reply, second, tagOf, tokens } from "./test/changes.ts";
import { session } from "./test/dispatch.ts";
import { advance, start } from "./test/journal-store.ts";

const scratch = async <A>(use: (file: string) => Promise<A>) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ownmcp-change-"));
  try {
    return await use(path.join(directory, "dispatch.sqlite"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const withAssistants = assistantsOf(scratch, { tools: ["send_message", "reply", "invite", "accept", "dismiss_job", "get_messages"], reads: ["get_messages"] });

describe("a change after a live read", () => {
  test("sends to the member id that the site has now, in a browser of its own, with a new value each time", async () => {
    const seen = await withAssistants(({ site, first }) => Effect.gen(function* () {
      const outcomes = [yield* first("send_message", { ...hello, name: " pat ray ", text: " Hello\n" }), yield* first("send_message", { ...hello, text: "Later" })];
      return { outcomes: outcomes.map((outcome) => ("value" in outcome ? outcome.value : outcome)), sent: site.sent, tokens: new Set(tokens(site)).size };
    }));
    const result = { state: "done", result: { id: "x-1" }, undo: "Delete it within 60 minutes." };
    expect({ ...seen, sent: seen.sent.map(({ body: { to, text }, exclusive }) => ({ to: to ?? null, text: text ?? null, exclusive })) }).toEqual({ outcomes: [result, result], sent: [{ to: "m-7", text: "Hello", exclusive: true }, { to: "m-7", text: "Later", exclusive: true }], tokens: 2 });
  });

  test("sends nothing to a recipient with another name, and records no change", async () => {
    const seen = await withAssistants(({ site, journal, first }) => Effect.gen(function* () {
      const outcomes = [yield* first("send_message", { ...hello, name: "Ada Test" }), yield* first("reply", { conversation: "c-2", title: "Lunch", count: 3, text: "Hi" })];
      return { outcomes: outcomes.map(tagOf), sent: site.sent.length, claims: (yield* journal.claims).map(({ outcome }) => outcome) };
    }));
    expect(seen).toEqual({ outcomes: ["RecipientMismatch", "RecipientMismatch"], sent: 0, claims: ["not_sent", "not_sent"] });
  });

  test("sends nothing once the assistant lost its right while the recipient was read", async () => {
    const seen = await withAssistants(({ site, journal, first, withdraw }) => Effect.gen(function* () {
      site.onRead.push(withdraw);
      return { outcome: tagOf(yield* first("send_message", hello)), reads: site.reads(), sent: site.sent.length, claims: (yield* journal.claims).map(({ outcome }) => outcome) };
    }));
    expect(seen).toEqual({ outcome: "GrantDenied", reads: 1, sent: 0, claims: ["not_sent"] });
  });

  test("ends with the state that the site already has, and asks again the next time", async () => {
    const seen = await withAssistants(({ site, first }) => Effect.gen(function* () {
      const invite = { person: "pat", name: "Pat Ray", intentId: "i-1" };
      site.answers["/api/people/pat"] = { ...pat, relation: "CONNECTED" };
      site.answers["/api/invitations"] = { elements: [] };
      const states = [yield* first("invite", invite), yield* first("accept", { person: "pat", name: "Pat Ray" })];
      site.answers["/api/people/pat"] = pat;
      return { states, sent: site.sent.length, later: yield* first("invite", invite) };
    }));
    expect({ states: seen.states, sent: seen.sent, later: tagOf(seen.later) }).toEqual({ states: [{ value: { state: "already_connected" } }, { value: { state: "no_open_invitation" } }], sent: 0, later: "sent" });
  });

  test("takes an empty reply as done", async () => {
    const seen = await withAssistants(({ site, first }) => Effect.map(first("accept", { person: "pat", name: "Pat Ray" }), (outcome) => ({ value: "value" in outcome ? outcome.value : outcome, sent: site.sent.map(({ path: at, body }) => [at, body]) })));
    expect(seen).toEqual({ value: { state: "done", result: {} }, sent: [["/api/invitations/i-1", { secret: "s-1" }]] });
  });

  test.each<readonly [string, Reply, string, number]>([
    ["a lost reply", "arrives unseen", "OutcomeUnknown", 1],
    ["a sign-out", 401, "OutcomeUnknown", 1],
    ["a rate limit", 429, "OutcomeUnknown", 1],
    ["an error of the site", 500, "OutcomeUnknown", 1],
    ["a status that may answer a second copy", 422, "OutcomeUnknown", 1],
    ["a refusal that names the message", "is refused", "UpstreamChanged", 2],
    ["a browser that is gone before the send", "finds no browser", "SessionUnavailable", 1],
  ])("after %s", async (_name, reply, tag, sent) => {
    const seen = await withAssistants(({ site, first }) => Effect.gen(function* () {
      site.replies.push(reply);
      const before = site.reads();
      const outcome = tagOf(yield* first("send_message", hello));
      const reads = site.reads() - before;
      yield* advance(second);
      yield* first("send_message", hello);
      return { outcome, reads, sent: site.sent.length };
    }));
    expect(seen).toEqual({ outcome: tag, reads: 1, sent });
  });
});

type Step = { readonly who?: "second" | "elsewhere"; readonly reply?: Reply; readonly wait?: number; readonly tool?: "reply"; readonly input?: Input; readonly control?: "intent" | "repeat newest" | "repeat oldest" };

describe("a message with the same recipient and text", () => {
  const played = (steps: ReadonlyArray<Step>) =>
    withAssistants(({ site, ...callers }) => Effect.gen(function* () {
      const outcomes: Outcome[] = [];
      const ids: string[] = [];
      for (const [index, { who, reply, wait = 0, tool, input = {}, control }] of steps.entries()) {
        yield* advance(wait);
        if (reply !== undefined) site.replies.push(reply);
        const controls = control === undefined ? {} : control === "intent" ? { intentId: `intent-${index}` } : { repeatOf: (control === "repeat newest" ? ids.at(-1) : ids[0]) ?? "" };
        const asked = callers[who ?? "first"](tool ?? "send_message", { ...(tool === undefined ? hello : "title" in input ? { text: hello.text } : answer), ...input, ...controls });
        const before = site.sent.length;
        const fiber = yield* Effect.forkChild(asked);
        if (reply === "hangs") {
          yield* reached(() => site.sent.length > before);
          yield* advance(second);
          yield* Fiber.interrupt(fiber);
          continue;
        }
        const outcome = yield* Fiber.join(fiber);
        outcomes.push(outcome);
        if (idOf(outcome) !== "") ids.push(idOf(outcome));
      }
      return { outcomes, tokens: tokens(site), ids };
    }));

  test.each<readonly [string, ReadonlyArray<Step>, ReadonlyArray<string>, number]>([
    ["under another spelling of the name", [{}, { input: { name: "pat  RAY" } }], ["sent", "AttemptHeld"], 1],
    ["as a reply in the conversation", [{}, { tool: "reply" }], ["sent", "AttemptHeld"], 1],
    ["with a new intent 1 s later", [{}, { wait: second, control: "intent" }], ["sent", "AttemptHeld"], 1],
    ["from a second assistant", [{}, { who: "second" }], ["sent", "AttemptHeld"], 1],
    ["from another account", [{}, { who: "elsewhere" }], ["sent", "sent"], 2],
    ["in a group, whose key is the conversation", [{ tool: "reply", input: { conversation: "c-2", title: "Lunch", count: 2 } }, {}], ["sent", "sent"], 2],
    ["with other text", [{}, { input: { text: "Hello!" } }], ["sent", "sent"], 2],
    ["11 min later", [{}, { wait: 11 * minute }], ["sent", "sent"], 2],
    ["on purpose", [{}, { control: "repeat newest" }], ["sent", "sent"], 2],
    ["on purpose from a second assistant", [{}, { who: "second", tool: "reply", control: "repeat newest" }], ["sent", "sent"], 2],
    ["on purpose after an older one", [{}, { control: "repeat newest" }, { control: "repeat oldest" }], ["sent", "sent", "AttemptHeld"], 2],
    ["30 s after a lost reply", [{ reply: "arrives unseen" }, { wait: 30 * second, control: "intent" }], ["OutcomeUnknown", "AttemptHeld"], 1],
    ["after a lost reply", [{ reply: "arrives unseen" }, { wait: 61 * second }], ["OutcomeUnknown", "AttemptOpen"], 1],
    ["after a lost reply from a second assistant", [{ reply: "arrives unseen" }, { who: "second", wait: 61 * second }], ["OutcomeUnknown", "AttemptOpen"], 1],
    ["30 s after the client ended the call", [{ reply: "hangs" }, { wait: 30 * second, control: "intent" }], ["AttemptHeld"], 1],
    ["after the client ended the call", [{ reply: "hangs" }, { wait: 61 * second }], ["AttemptOpen"], 1],
  ])("%s", async (_name, steps, outcomes, sent) => {
    const seen = await played(steps);
    expect({ outcomes: seen.outcomes.map(tagOf), sent: seen.tokens.length, different: new Set(seen.tokens).size }).toEqual({ outcomes: [...outcomes], sent, different: sent });
  });

  test("goes out after a yes as the same request, also the third time, and from a second assistant", async () => {
    const wait = 61 * second;
    const seen = await played([{ reply: "arrives unseen" }, { wait, control: "intent", reply: "arrives unseen" }, { wait, who: "second", tool: "reply", control: "intent" }, { wait: 11 * minute }]);
    expect({ outcomes: seen.outcomes.map(tagOf), same: new Set(seen.tokens.slice(0, 3)).size, all: new Set(seen.tokens).size, sent: seen.tokens.length }).toEqual({ outcomes: ["OutcomeUnknown", "OutcomeUnknown", "sent", "sent"], same: 1, all: 2, sent: 4 });
  });

  test("names the time, the attempt and a second assistant, but no more", async () => {
    const { outcomes, ids } = await played([{}, { wait: minute, who: "second" }, { wait: 10 * minute }]);
    expect(outcomes[1]).toMatchObject({ _tag: "AttemptHeld", attempt: ids[0], reason: "sent", another: true });
    expect("at" in (outcomes[1] ?? {}) && JSON.stringify(outcomes[1])).toContain(new Date(start).toISOString());
    expect(outcomes[2]).toMatchObject({ value: { sentBefore: new Date(start).toISOString() } });
  });

  test("names the tool that shows the conversation to an assistant that may use it, else the site", async () => {
    const wait = 61 * second;
    const { outcomes } = await played([{ reply: "arrives unseen" }, { wait }, { who: "second" }]);
    expect(outcomes.slice(1)).toEqual([expect.objectContaining({ _tag: "AttemptOpen", look: { tool: "get_messages" } }), expect.objectContaining({ _tag: "AttemptOpen", look: {} })]);
  });

  test("names no attempt that has other content", async () => {
    expect((await played([{}, { input: { text: "Bye" }, control: "repeat newest" }])).outcomes.map(tagOf)).toEqual(["sent", "InputInvalid"]);
  });

  test("is held for the account that took over a deleted one, and goes out after a yes as the same request", async () => {
    const wait = 61 * second;
    const seen = await withAssistants(({ site, journal, first, elsewhere }) => Effect.gen(function* () {
      site.replies.push("arrives unseen");
      const outcomes = [yield* first("send_message", hello)];
      yield* journal.takeOver("account-b", [session.account]);
      yield* advance(wait);
      outcomes.push(yield* elsewhere("send_message", hello), yield* elsewhere("send_message", { ...hello, intentId: "yes" }));
      return { outcomes: outcomes.map(tagOf), sent: site.sent.length, different: new Set(tokens(site)).size };
    }));
    expect(seen).toEqual({ outcomes: ["OutcomeUnknown", "AttemptOpen", "sent"], sent: 2, different: 1 });
  });

  test("goes out once if two assistants send it at the same time", async () => {
    const seen = await withAssistants(({ site, first, second: other }) => Effect.map(Effect.all([first("send_message", hello), other("reply", answer), first("send_message", hello)], { concurrency: "unbounded" }), (outcomes) => ({ outcomes: outcomes.map(tagOf).toSorted(), sent: site.sent.length })));
    expect(seen).toEqual({ outcomes: ["AttemptHeld", "AttemptHeld", "sent"], sent: 1 });
  });
});

describe("a change that may be repeated", () => {
  test("is sent each time, so the last one counts", async () => {
    const seen = await withAssistants(({ site, first }) => Effect.gen(function* () {
      for (const undo of [false, true, false]) yield* first("dismiss_job", { job: "7", undo });
      return site.sent.map(({ path: at }) => at);
    }));
    expect(seen).toEqual(["/api/jobs/7?action=dismiss", "/api/jobs/7?action=undoDismiss", "/api/jobs/7?action=dismiss"]);
  });

  test("is held after a lost reply, until a new intent", async () => {
    const seen = await withAssistants(({ site, first }) => Effect.gen(function* () {
      site.replies.push("arrives unseen");
      return [yield* first("dismiss_job", { job: "7" }), yield* first("dismiss_job", { job: "7" }), yield* first("dismiss_job", { job: "7", intentId: "yes" })].map(tagOf);
    }));
    expect(seen).toEqual(["OutcomeUnknown", "OutcomeUnknown", "sent"]);
  });
});

describe("a class with a smallest distance", () => {
  const spaced = (seconds: number): Edit => [["limits", "classes", "changes", "apartSeconds"], seconds];

  test("sends a change only after that time, in order, for all assistants", async () => {
    const seen = await withAssistants(({ site, first, second: other }) => Effect.gen(function* () {
      const calls = yield* Effect.forkChild(Effect.all([first("dismiss_job", { job: "1" }), other("dismiss_job", { job: "2" }), first("dismiss_job", { job: "3" })], { concurrency: "unbounded" }));
      for (let passed = 0; passed < 25; passed += 1) yield* advance(second);
      return { outcomes: (yield* Fiber.join(calls)).map(tagOf), gaps: site.sent.slice(1).map(({ at }, index) => at - (site.sent[index]?.at ?? 0) >= 10 * second) };
    }), spaced(10));
    expect(seen).toEqual({ outcomes: ["sent", "sent", "sent"], gaps: [true, true] });
  });

  test("names the time if it is longer than a call may wait", async () => {
    const seen = await withAssistants(({ site, first }) => Effect.gen(function* () {
      const outcomes = [yield* first("dismiss_job", { job: "1" }), yield* first("dismiss_job", { job: "2" })];
      return { outcomes: outcomes.map(tagOf), sent: site.sent.length };
    }), spaced(120));
    expect(seen).toEqual({ outcomes: ["sent", "RateLimited"], sent: 1 });
  });
});
