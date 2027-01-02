import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { toToolResult } from "@ownmcp.dev/contracts/errors";
import { Effect, Fiber, Layer, Result } from "effect";
import { Digest } from "effect/crypto";
import { TestClock } from "effect/testing";
import { type Edit, written } from "../format/test/people.ts";
import { makeDispatcher, settingsOf } from "./dispatcher.ts";
import { ExecutorLease, fixedLease } from "./executor.ts";
import { profileOf, scopeOf } from "./grant.ts";
import { layerZones } from "./schedule.ts";
import { answer, assistantsOf, compiledWith, hello, idOf, type Input, makeSite, minute, namedIn, type Outcome, pat, reached, type Reply, second, tagOf, tokens } from "./test/changes.ts";
import { always, fencedBy, grantedFor, session } from "./test/dispatch.ts";
import { advance, hour, runAt, start, withJournal } from "./test/journal-store.ts";

const scratch = async <A>(use: (file: string) => Promise<A>) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ownmcp-change-"));
  try {
    return await use(path.join(directory, "dispatch.sqlite"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const said = (outcome: Outcome) => ("_tag" in outcome ? toToolResult(outcome).content[0].text : "");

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

  test("sends nothing for an empty name, also if the site shows an empty one", async () => {
    const seen = await withAssistants(({ site, first }) => Effect.gen(function* () {
      site.answers["/api/people/pat"] = { ...pat, name: " " };
      const outcomes = [yield* first("send_message", { ...hello, name: " " }), yield* first("invite", { person: "pat", name: "" })];
      return { outcomes: outcomes.map(tagOf), sent: site.sent.length };
    }));
    expect(seen).toEqual({ outcomes: ["RecipientMismatch", "RecipientMismatch"], sent: 0 });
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

type Step = { readonly who?: "second" | "elsewhere"; readonly reply?: Reply; readonly wait?: number; readonly tool?: "reply"; readonly input?: Input; readonly control?: "intent" | "repeat newest" | "repeat oldest" | "yes" };

describe("a message with the same recipient and text", () => {
  const played = (steps: ReadonlyArray<Step>) =>
    withAssistants(({ site, ...callers }) => Effect.gen(function* () {
      const outcomes: Outcome[] = [];
      const ids: string[] = [];
      for (const [index, { who, reply, wait = 0, tool, input = {}, control }] of steps.entries()) {
        yield* advance(wait);
        if (reply !== undefined) site.replies.push(reply);
        const controls = control === undefined ? {} : control === "intent" ? { intentId: `intent-${index}` } : { repeatOf: control === "yes" ? namedIn(outcomes.at(-1)) : ((control === "repeat newest" ? ids.at(-1) : ids[0]) ?? "") };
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
    ["on purpose twice for the same one", [{}, { control: "repeat newest" }, { control: "repeat oldest" }], ["sent", "sent", "sent"], 2],
    ["30 s after a lost reply", [{ reply: "arrives unseen" }, { wait: 30 * second, control: "intent" }], ["OutcomeUnknown", "AttemptOpen"], 1],
    ["after a lost reply with a new intent that nobody asked for", [{ reply: "arrives unseen" }, { wait: 61 * second, control: "intent" }], ["OutcomeUnknown", "AttemptOpen"], 1],
    ["with the yes of another assistant", [{ reply: "arrives unseen" }, { wait: 61 * second }, { who: "second", tool: "reply", control: "intent" }], ["OutcomeUnknown", "AttemptOpen", "AttemptOpen"], 1],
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
    const seen = await played([{ reply: "arrives unseen" }, { wait }, { control: "yes", reply: "arrives unseen" }, { wait, who: "second", tool: "reply" }, { who: "second", tool: "reply", control: "yes" }, { wait: 11 * minute }]);
    expect({ outcomes: seen.outcomes.map(tagOf), same: new Set(seen.tokens.slice(0, 3)).size, all: new Set(seen.tokens).size, sent: seen.tokens.length }).toEqual({ outcomes: ["OutcomeUnknown", "AttemptOpen", "OutcomeUnknown", "AttemptOpen", "sent", "sent"], same: 1, all: 2, sent: 4 });
  });

  test("needs a new answer and a new yes after a second lost reply", async () => {
    const wait = 61 * second;
    const seen = await played([{ reply: "arrives unseen" }, { wait }, { control: "yes", reply: "arrives unseen" }, { wait, control: "intent" }, { control: "yes" }]);
    expect({ outcomes: seen.outcomes.map(tagOf), sent: seen.tokens.length }).toEqual({ outcomes: ["OutcomeUnknown", "AttemptOpen", "OutcomeUnknown", "AttemptOpen", "sent"], sent: 3 });
  });

  test("takes no intent as a yes, a used one and a new one, and goes out for the attempt that it named", async () => {
    const seen = await withAssistants(({ site, first }) => Effect.gen(function* () {
      site.replies.push("arrives unseen");
      const outcomes = [yield* first("send_message", hello)];
      yield* advance(30 * second);
      outcomes.push(yield* first("send_message", { ...hello, intentId: "mine" }));
      yield* advance(31 * second);
      for (const intentId of ["mine", "mine", "new"]) outcomes.push(yield* first("send_message", { ...hello, intentId }));
      outcomes.push(yield* first("send_message", { ...hello, repeatOf: namedIn(outcomes.at(-1)) }));
      return { outcomes: outcomes.map(tagOf), sent: site.sent.length };
    }));
    expect(seen).toEqual({ outcomes: ["OutcomeUnknown", "AttemptOpen", "AttemptOpen", "AttemptOpen", "AttemptOpen", "sent"], sent: 2 });
  });

  test("takes no intent as a yes that waited for an earlier send", async () => {
    const seen = await withAssistants(({ site, first }) => Effect.gen(function* () {
      site.replies.push("hangs");
      const open = yield* Effect.forkChild(first("send_message", hello));
      yield* reached(() => site.sent.length === 1);
      const held = yield* first("send_message", { ...hello, intentId: "mine" });
      yield* Fiber.interrupt(open);
      yield* advance(61 * second);
      const asked = yield* first("send_message", hello);
      const again = yield* first("send_message", { ...hello, intentId: "mine" });
      return { outcomes: [held, asked, again].map(tagOf), reason: "reason" in held ? held.reason : undefined, sent: site.sent.length };
    }));
    expect(seen).toEqual({ outcomes: ["AttemptHeld", "AttemptOpen", "AttemptOpen"], reason: "underway", sent: 1 });
  });

  test("keeps a yes whose send never left, so the same one may go out later", async () => {
    const seen = await withAssistants(({ site, first }) => Effect.gen(function* () {
      site.replies.push("arrives unseen");
      const outcomes = [yield* first("send_message", hello)];
      yield* advance(61 * second);
      outcomes.push(yield* first("send_message", hello));
      site.replies.push("finds no browser");
      const repeatOf = namedIn(outcomes[1]);
      for (let calls = 0; calls < 2; calls += 1) outcomes.push(yield* first("send_message", { ...hello, repeatOf }));
      return { first: outcomes.slice(0, 2).map(tagOf), last: outcomes.slice(3).map(tagOf), sent: site.sent.length };
    }));
    expect(seen).toEqual({ first: ["OutcomeUnknown", "AttemptOpen"], last: ["sent"], sent: 2 });
  });

  test("goes out again for the same yes after each refusal of the site, names it each time, and uses up the limit", async () => {
    const seen = await withAssistants(({ site, first }) => Effect.gen(function* () {
      site.replies.push("arrives unseen", "is refused", "is refused");
      const outcomes = [yield* first("send_message", hello)];
      yield* advance(61 * second);
      outcomes.push(yield* first("send_message", hello));
      const repeatOf = namedIn(outcomes[1]);
      for (let calls = 0; calls < 3; calls += 1) outcomes.push(yield* first("send_message", { ...hello, repeatOf }));
      return { outcomes: outcomes.map(tagOf), sent: site.sent.length };
    }), [["limits", "classes", "changes"], { window: "utcDay", recommended: 3, maximum: 3 }]);
    expect(seen).toEqual({ outcomes: ["OutcomeUnknown", "AttemptOpen", "UpstreamChanged", "UpstreamChanged", "RateLimited"], sent: 3 });
  });

  test("tells an assistant within 60 s of a lost reply to look, to ask, and when to call again", async () => {
    const { outcomes } = await played([{ reply: "arrives unseen" }, { wait: 30 * second }]);
    const attempt = namedIn(outcomes[1]);
    const text = outcomes.slice(1).map(said).join("");
    const until = new Date(start + minute).toISOString();
    expect(text).toContain("Look for it with get_messages and tell the person whether it is there.");
    expect(text).toContain(`after a yes and not before ${until}, call again with repeatOf ${attempt} in place of intentId.`);
    expect(text).not.toContain("then call again.");
  });

  test("sends one copy for repeatOf called twice, and answers the second call with that copy", async () => {
    const seen = await withAssistants(({ site, first }) => Effect.gen(function* () {
      const one = yield* first("send_message", hello);
      yield* advance(minute);
      const two = yield* first("send_message", { ...hello, repeatOf: idOf(one) });
      const again = yield* first("send_message", { ...hello, repeatOf: idOf(one) });
      return { again, newest: idOf(two), sent: site.sent.length };
    }));
    expect(seen).toEqual({ again: expect.objectContaining({ value: { duplicateOf: seen.newest, outcome: "committed" } }), newest: expect.any(String), sent: 2 });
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

  test("is held for the account that took over a deleted one, and goes out after a yes as the same request, also with a new start in between", async () => {
    const wait = 61 * second;
    const seen = await withAssistants(({ site, journal, first, elsewhere }) => Effect.gen(function* () {
      site.replies.push("arrives unseen");
      const outcomes = [yield* first("send_message", hello)];
      yield* journal.forget([session.account]);
      yield* journal.takeOver("account-b", [session.account]);
      yield* advance(wait);
      outcomes.push(yield* elsewhere("send_message", hello));
      yield* journal.forget([session.account]);
      outcomes.push(yield* elsewhere("send_message", { ...hello, repeatOf: namedIn(outcomes[1]) }));
      return { outcomes: outcomes.map(tagOf), sent: site.sent.length, different: new Set(tokens(site)).size };
    }));
    expect(seen).toEqual({ outcomes: ["OutcomeUnknown", "AttemptOpen", "sent"], sent: 2, different: 1 });
  });

  test.each<readonly [string, Reply, string]>([
    ["a lost reply", "arrives unseen", "AttemptOpen"],
    ["a success", "arrives", "AttemptHeld"],
  ])("is held after %s if a new version of the recipe names the recipient by another value", async (_, reply, held) => {
    const seen = await withAssistants(({ site, first, updated }) => Effect.gen(function* () {
      site.replies.push(reply);
      yield* first("send_message", hello);
      yield* advance(61 * second);
      return { outcome: tagOf(yield* (yield* updated([["operations", "relation", "projection", "member"], "#/id"]))("send_message", hello)), sent: site.sent.length };
    }));
    expect(seen).toEqual({ outcome: held, sent: 1 });
  });

  test.each<readonly [string, ReadonlyArray<Edit>]>([
    ["names the recipient by another value", [[["operations", "relation", "projection", "member"], "#/id"]]],
    ["sends it by an operation with another name", [[["operations", "sendNow"], written().operations["send"]], [["tools", "send_message", "task", "write"], "sendNow"]]],
  ])("is held after a deletion too, if a new version of the recipe %s", async (_, edits) => {
    const seen = await withAssistants(({ site, journal, first, updated }) => Effect.gen(function* () {
      site.replies.push("arrives unseen");
      yield* first("send_message", hello);
      yield* journal.forget([session.account]);
      yield* advance(61 * second);
      return { outcome: tagOf(yield* (yield* updated(...edits))("send_message", hello)), sent: site.sent.length };
    }));
    expect(seen).toEqual({ outcome: "AttemptOpen", sent: 1 });
  });

  test.each([
    ["2 min", 2 * minute, 61 * second],
    ["8 h", 8 * hour, 8 * hour + 11 * minute],
  ])("asks the person about a lost second copy after the clock was set back by %s", async (_, back, wait) => {
    const seen = await withAssistants(({ site, first }) => Effect.gen(function* () {
      yield* advance(9 * hour);
      const one = yield* first("send_message", hello);
      yield* TestClock.setTime(start + 9 * hour - back);
      site.replies.push("arrives unseen");
      yield* first("send_message", { ...hello, repeatOf: idOf(one) });
      yield* advance(wait);
      return { outcomes: [yield* first("send_message", hello), yield* first("send_message", { ...hello, repeatOf: idOf(one) })].map(tagOf), sent: site.sent.length };
    }));
    expect(seen).toEqual({ outcomes: ["AttemptOpen", "AttemptOpen"], sent: 2 });
  });

  test("goes out once for two yes at the same time", async () => {
    const seen = await withAssistants(({ site, first }) => Effect.gen(function* () {
      site.replies.push("arrives unseen");
      yield* first("send_message", hello);
      yield* advance(61 * second);
      const repeatOf = namedIn(yield* first("send_message", hello));
      yield* Effect.all([first, first, first].map((call) => call("send_message", { ...hello, repeatOf })), { concurrency: "unbounded" });
      return { sent: site.sent.length, different: new Set(tokens(site)).size };
    }));
    expect(seen).toEqual({ sent: 2, different: 1 });
  });

  test("goes out once if two assistants send it at the same time", async () => {
    const seen = await withAssistants(({ site, first, second: other }) => Effect.map(Effect.all([first("send_message", hello), other("reply", answer), first("send_message", hello)], { concurrency: "unbounded" }), (outcomes) => ({ outcomes: outcomes.map(tagOf).toSorted(), sent: site.sent.length })));
    expect(seen).toEqual({ outcomes: ["AttemptHeld", "AttemptHeld", "sent"], sent: 1 });
  });
});

describe("a message after a restart of the engine", () => {
  const fresh: ReadonlyArray<Edit> = [
    [["operations", "send", "request", "slots", "fresh"], { from: "unique", as: "uuid" }],
    [["operations", "send", "request", "slots", "token"], undefined],
    [["operations", "send", "request", "body", "value", "token"], "{fresh}"],
    [["operations", "send", "outcomes", 1, "equal", "#/token", "slot"], "fresh"],
  ];
  const added: ReadonlyArray<Edit> = [
    [["operations", "send", "request", "slots", "fresh"], { from: "unique", as: "uuid" }],
    [["operations", "send", "request", "body", "value", "fresh"], "{fresh}"],
  ];
  const restarted = (steps: ReadonlyArray<{ readonly intentId?: string; readonly yes?: true; readonly reply?: Reply; readonly wait?: number; readonly edits?: ReadonlyArray<Edit> }>) =>
    scratch((file) => {
      const site = makeSite();
      const principal = Result.getOrThrow(profileOf("profile-1"));
      const rights = grantedFor({ send_message: "write" });
      const authorities = fencedBy(Effect.succeed({ ...rights, principal, grant: { ...rights.grant, principal: { entry: "stdio" as const, profile: "profile-1" } } }));
      return runAt(Effect.gen(function* () {
        const outcomes: string[] = [];
        let named = "";
        for (const [index, { intentId, yes, reply, wait = 0, edits = [] }] of steps.entries()) {
          yield* advance(wait);
          if (reply !== undefined) site.replies.push(reply);
          const { limits, bindings } = compiledWith({ tools: ["send_message", "get_messages"], reads: ["get_messages"] }, ...edits);
          const called = withJournal(file, (journal) =>
            Effect.scoped(Effect.flatMap(makeDispatcher<never>(journal, settingsOf(limits, always), bindings, { ...session, scope: scopeOf(principal), authorities }), ({ dispatch }) => Effect.result(dispatch({ tool: "send_message", input: { ...hello, ...(intentId === undefined ? {} : { intentId }), ...(yes === undefined ? {} : { repeatOf: named }) } })))), { generation: index === 0 ? "fresh" : "retained" });
          const result = yield* called;
          if (Result.isFailure(result)) named = namedIn(result.failure);
          outcomes.push(Result.isSuccess(result) ? "sent" : result.failure._tag);
        }
        return { outcomes, tokens: tokens(site), drawn: site.sent.map(({ body }) => [body["token"], body["fresh"]]) };
      }).pipe(Effect.provideService(ExecutorLease, fixedLease(site.executor)), Effect.provide(Layer.mergeAll(Digest.layerWebCrypto, layerZones))));
    });
  const wait = 61 * second;

  test("still takes the yes that names the attempt, and no intent for it", async () => {
    const { outcomes, tokens: seen } = await restarted([{ reply: "arrives unseen" }, { intentId: "mine", wait: 30 * second }, { intentId: "mine", wait }, { yes: true }]);
    expect({ outcomes, sent: seen.length, different: new Set(seen).size }).toEqual({ outcomes: ["OutcomeUnknown", "AttemptOpen", "AttemptOpen", "sent"], sent: 2, different: 1 });
  });

  test.each<readonly [string, ReadonlyArray<Edit>, Array<Array<number | undefined>>]>([
    ["names the one value of a message another way", fresh, [[0, undefined], [1, undefined], [1, undefined]]],
    ["adds a second one", added, [[0, undefined], [0, 1], [0, 1]]],
  ])("goes out after a yes if the new version %s, and a further copy has the values of the last one", async (_, edits, values) => {
    const { outcomes, drawn } = await restarted([{ reply: "arrives unseen" }, { wait, edits }, { yes: true, edits, reply: "arrives unseen" }, { wait, edits }, { yes: true, edits }]);
    const known = [...new Set(drawn.flat())].filter((value) => value !== undefined);
    expect({ outcomes, values: drawn.map((one) => one.map((value) => (value === undefined ? undefined : known.indexOf(value)))) }).toEqual({ outcomes: ["OutcomeUnknown", "AttemptOpen", "OutcomeUnknown", "AttemptOpen", "sent"], values });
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

  test("sends every message that reads its recipient first, each after that time", async () => {
    const texts = ["One", "Two", "Three", "Four"];
    const seen = await withAssistants(({ site, first }) => Effect.gen(function* () {
      const calls = yield* Effect.forkChild(Effect.all(texts.map((text) => first("send_message", { ...hello, text })), { concurrency: "unbounded" }));
      for (let passed = 0; passed < 40; passed += 1) yield* advance(second);
      return { outcomes: (yield* Fiber.join(calls)).map(tagOf), gaps: site.sent.slice(1).map(({ at }, index) => at - (site.sent[index]?.at ?? 0) >= 10 * second) };
    }), spaced(10));
    expect(seen).toEqual({ outcomes: texts.map(() => "sent"), gaps: [true, true, true] });
  });

  test("reads the recipient again after the time in line", async () => {
    const seen = await withAssistants(({ site, first }) => Effect.gen(function* () {
      const calls = yield* Effect.forkChild(Effect.all(["1", "2", "3"].map((job) => first("dismiss_job", { job })), { concurrency: "unbounded" }));
      yield* reached(() => site.sent.length === 1);
      const message = yield* Effect.forkChild(first("send_message", hello));
      for (let passed = 0; passed < 30; passed += 1) yield* advance(second);
      site.answers["/api/people/pat"] = { ...pat, name: "Ada Test" };
      for (let passed = 0; passed < 60; passed += 1) yield* advance(second);
      return { jobs: (yield* Fiber.join(calls)).map(tagOf), message: tagOf(yield* Fiber.join(message)), messages: site.sent.filter(({ body }) => "text" in body).length };
    }), spaced(20));
    expect(seen).toEqual({ jobs: ["sent", "sent", "sent"], message: "RecipientMismatch", messages: 0 });
  });

  test("takes no intent as a yes that stood in line before the answer", async () => {
    const seen = await withAssistants(({ site, first }) => Effect.gen(function* () {
      site.replies.push("arrives unseen");
      yield* first("send_message", hello);
      yield* advance(61 * second);
      yield* first("dismiss_job", { job: "1" });
      const calls = yield* Effect.forkChild(Effect.all([first("send_message", hello), first("send_message", { ...hello, intentId: "early" })], { concurrency: "unbounded" }));
      for (let passed = 0; passed < 25; passed += 1) yield* advance(second);
      return { outcomes: (yield* Fiber.join(calls)).map(tagOf), sent: tokens(site).filter((token) => token !== undefined).length };
    }), spaced(10));
    expect(seen).toEqual({ outcomes: ["AttemptOpen", "AttemptOpen"], sent: 1 });
  });

  test("leaves its places to the next call if nobody waits for it any more", async () => {
    const seen = await withAssistants(({ site, first, waits }) => Effect.gen(function* () {
      yield* first("dismiss_job", { job: "1" });
      const message = yield* Effect.forkChild(first("send_message", hello));
      yield* advance(second);
      waits(false);
      yield* advance(20 * second);
      const left = { outcome: tagOf(yield* Fiber.join(message)), reads: site.reads() };
      waits(true);
      return { left, next: tagOf(yield* first("send_message", { ...hello, text: "Next" })), texts: site.sent.flatMap(({ body }) => ("text" in body ? [body["text"]] : [])) };
    }), spaced(20), [["limits", "routes", "api", "perMinute"], 3], [["operations", "dismiss", "route"], "page"]);
    expect(seen).toEqual({ left: { outcome: "CallerLeft", reads: 0 }, next: "sent", texts: ["Next"] });
  });

  test.each([5 * minute, 8 * hour])("names the time after 30 s of pauses if the clock was set back by %d ms", async (back) => {
    const seen = await withAssistants(({ site, first }) => Effect.gen(function* () {
      yield* advance(9 * hour);
      yield* first("dismiss_job", { job: "1" });
      yield* TestClock.setTime(start + 9 * hour - back);
      const waiting = yield* Effect.forkChild(first("dismiss_job", { job: "2" }));
      for (let passed = 0; passed < 31; passed += 1) yield* advance(second);
      const ended = waiting.pollUnsafe() !== undefined;
      yield* Fiber.interrupt(waiting);
      return { ended, sent: site.sent.length };
    }), spaced(10));
    expect(seen).toEqual({ ended: true, sent: 1 });
  });

  test("names the time if it is longer than a call may wait", async () => {
    const seen = await withAssistants(({ site, first }) => Effect.gen(function* () {
      const outcomes = [yield* first("dismiss_job", { job: "1" }), yield* first("dismiss_job", { job: "2" })];
      return { outcomes: outcomes.map(tagOf), sent: site.sent.length };
    }), spaced(120));
    expect(seen).toEqual({ outcomes: ["sent", "RateLimited"], sent: 1 });
  });
});
