import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Task } from "@ownmcp.dev/format/document";
import { Clock, Effect, Exit, Fiber, Scope } from "effect";
import { TestClock } from "effect/testing";
import { type Edit, refusedAt } from "../format/test/people.ts";
import { ReplyLost } from "./executor.ts";
import type { Presses } from "./page-press.ts";
import { assistantsOf, idOf, type Input, namedIn, type Parts, reached, type Reply, type Scratch, second, tagOf } from "./test/changes.ts";
import { advance, start } from "./test/journal-store.ts";

const scratch = async <A>(use: (file: string) => Promise<A>) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ownmcp-rules-"));
  try {
    return await use(path.join(directory, "dispatch.sqlite"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const origin = "https://people.example";
const text = { type: "string" };
const fields = (...names: ReadonlyArray<string>) => ({ type: "object", properties: Object.fromEntries(names.map((name) => [name, name === "person" ? { ...text, minLength: 1 } : text])), required: names });
const input = (...names: ReadonlyArray<string>) => Object.fromEntries(names.map((name) => [name, { from: "input", field: name }]));
const writes = { effect: "write", class: "changes", weight: 1, route: "api", condition: "exclusive_session" };

interface Sender {
  readonly edits: ReadonlyArray<Edit>;
  readonly at: ReadonlyArray<string>;
  readonly once: Edit;
  readonly input: (text: string) => Input;
}

const senders: { readonly [Kind in Task["kind"]]: Sender | "reads" } = {
  single: "reads",
  lookupThenRead: "reads",
  listPaged: "reads",
  listThenDetail: "reads",
  page: "reads",
  sections: "reads",
  tokenThenWrite: {
    edits: [
      [["operations", "relation", "output", "entity"], "person"],
      [["operations", "token"], { origin, method: "GET", path: "/api/token", input: { type: "object" }, projection: { token: "#/token" }, output: { schema: fields("token") }, effect: "read", class: "reads", weight: 1, route: "api" }],
      [["operations", "change"], {
        origin, method: "POST", path: "/api/notes", input: fields("person", "text"),
        request: { body: { kind: "json", value: { text: "{text}", token: "{token}" } }, slots: { ...input("text"), token: { from: "role", role: "token", field: "token" } } },
        projection: { id: "#/id" }, output: { schema: fields("id") }, ...writes,
        outcomes: [{ status: 201, equal: { "#/text": { from: "input", field: "text" } }, outcome: "committed" }], invalidates: [{ entity: "person", key: "person" }],
      }],
      [["tools", "change"], { description: "Leaves a note.", task: { kind: "tokenThenWrite", live: "relation", token: "token", write: "change" } }],
    ],
    at: ["operations", "change"],
    once: [["operations", "change", "request", "body", "value", "once"], "{once}"],
    input: (note) => ({ person: "pat", text: note }),
  },
  write: {
    edits: [
      [["operations", "change"], {
        origin, method: "POST", path: "/api/notes", input: fields("text"), request: { body: { kind: "json", value: { text: "{text}" } }, slots: input("text") },
        projection: { id: "#/id" }, output: { schema: fields("id") }, ...writes, outcomes: [{ status: 201, equal: { "#/text": { from: "input", field: "text" } }, outcome: "committed" }],
      }],
      [["tools", "change"], { description: "Leaves a note.", task: { kind: "write", write: "change" } }],
    ],
    at: ["operations", "change"],
    once: [["operations", "change", "request", "body", "value", "once"], "{once}"],
    input: (note) => ({ text: note }),
  },
  press: {
    edits: [
      [["presses", "archive", "repeatable"], undefined],
      [["tools", "change"], { description: "Archives a job.", task: { kind: "press", press: "archive" } }],
    ],
    at: ["presses", "archive"],
    once: [["presses", "archive", "request", "query"], [{ name: "stage", value: "{once}" }]],
    input: (title) => ({ job: title, title }),
  },
};

const sending = Object.entries(senders).flatMap(([kind, sender]) => (sender === "reads" ? [] : [[kind, sender] as const]));

const played = <A>({ edits }: Sender, more: ReadonlyArray<Edit>, use: (parts: Parts & { readonly sent: () => ReadonlyArray<number>; readonly loses: (reply?: Reply) => void; readonly hangs: () => () => void }) => Effect.Effect<A, unknown>, stored: Scratch = scratch, generation?: "fresh" | "retained") => {
  const pressed: number[] = [];
  const ends: Array<"lost" | Promise<void>> = [];
  const presses: Presses = (visit, handOver) =>
    Effect.as(
      Effect.catchTag(
        handOver(() => Effect.gen(function* () {
          pressed.push(yield* Clock.currentTimeMillis);
          const end = ends.shift();
          if (end === "lost") return yield* new ReplyLost({ operation: visit.operation });
          if (end !== undefined) yield* Effect.promise(() => end);
        })),
        "NotPressed",
        () => Effect.die("the press was handed over"),
      ),
      { kind: "did", did: { state: "done" } } as const,
    );
  return assistantsOf(stored, { tools: ["change", "get_messages"], presses: ["archive"], reads: ["get_messages"] }, () => presses, generation)((parts) => {
    parts.site.answers["/api/token"] = { token: "t-1" };
    const loses = (reply: Reply = "arrives unseen") => {
      ends.push("lost");
      parts.site.replies.push(reply);
    };
    const hangs = () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      ends.push(promise);
      parts.site.replies.push(promise);
      return resolve;
    };
    return use({ ...parts, loses, hangs, sent: () => [...pressed, ...parts.site.sent.map(({ at }) => at)] });
  }, ...edits, ...more);
};

const spaced: ReadonlyArray<Edit> = [[["limits", "classes", "changes", "apartSeconds"], 10]];
const spacedElsewhere: ReadonlyArray<Edit> = [[["limits", "classes", "weekly", "apartSeconds"], 10]];

describe.each(sending)("a %s task", (kind, sender) => {
  test.each<readonly [string, ReadonlyArray<Edit>]>([
    ["its class", spaced],
    ["a further class", [...spacedElsewhere, [[...sender.at, "furtherClasses"], ["weekly"]]]],
  ])("keeps the smallest distance of %s", async (_, edits) => {
    const seen = await played(sender, edits, ({ first, sent }) => Effect.gen(function* () {
      const calls = yield* Effect.forkChild(Effect.all(["1", "2"].map((name) => first("change", sender.input(name))), { concurrency: "unbounded" }));
      for (let passed = 0; passed < 25; passed += 1) yield* advance(second);
      const outcomes = (yield* Fiber.join(calls)).map(tagOf);
      const [one = 0, two = 0] = sent();
      return { outcomes, isApart: two - one >= 10 * second };
    }));
    expect(seen).toEqual({ outcomes: ["sent", "sent"], isApart: true });
  });

  test.each<readonly [string, ReadonlyArray<Edit>, number]>([
    ["once", [], 1],
    ["each time if it may be repeated", [[[...sender.at, "repeatable"], true]], 2],
  ])("sends an equal change %s", async (_, edits, times) => {
    const seen = await played(sender, edits, ({ first, sent }) => Effect.gen(function* () {
      for (let call = 0; call < 2; call += 1) yield* first("change", sender.input("1"));
      return sent().length;
    }));
    expect(seen).toBe(times);
  });

  test("asks the person before a second copy of a change without an answer, also under a new intent", async () => {
    const seen = await played(sender, [], ({ first, sent, loses }) => Effect.gen(function* () {
      loses();
      const outcomes = [yield* first("change", sender.input("1"))];
      yield* advance(61 * second);
      for (const intentId of ["new", "new", "newer"]) outcomes.push(yield* first("change", { ...sender.input("1"), intentId }));
      outcomes.push(yield* first("change", { ...sender.input("1"), repeatOf: namedIn(outcomes.at(-1)) }));
      return { outcomes: outcomes.map(tagOf), sent: sent().length };
    }));
    expect(seen).toEqual({ outcomes: ["OutcomeUnknown", "AttemptOpen", "AttemptOpen", "AttemptOpen", "sent"], sent: 2 });
  });

  test("sends no second copy under a new intent while the first one is at the site", async () => {
    const seen = await played(sender, [], ({ first, sent, hangs }) => Effect.gen(function* () {
      hangs();
      yield* Effect.forkChild(first("change", sender.input("1")));
      yield* reached(() => sent().length === 1);
      const outcome = tagOf(yield* first("change", { ...sender.input("1"), intentId: "new" }));
      return { isSent: outcome === "sent", sent: sent().length };
    }));
    expect(seen).toEqual({ isSent: false, sent: 1 });
  });

  test.each(["in the same engine", "after a restart"])("sends no second copy after a yes that comes %s, if the first one arrived since the question, and repeats it on request", async (when) => {
    const seen = await scratch(async (file) => {
      const answered = ({ first }: Parts, arrived: string) => Effect.gen(function* () {
        const yes = yield* first("change", { ...sender.input("1"), intentId: "yes" });
        const again = yield* first("change", { ...sender.input("1"), repeatOf: arrived });
        return [yes, again].map(tagOf);
      });
      const asked = await played(sender, [], (parts) => Effect.gen(function* () {
        const arrive = parts.hangs();
        const running = yield* Effect.forkChild(parts.first("change", sender.input("1")));
        yield* reached(() => parts.sent().length === 1);
        const question = tagOf(yield* parts.first("change", { ...sender.input("1"), intentId: "new" }));
        yield* advance(second);
        arrive();
        const arrived = idOf(yield* Fiber.join(running));
        yield* advance(second);
        return { isHeld: question !== "sent", arrived, outcomes: when === "after a restart" ? [] : yield* answered(parts, arrived), sent: parts.sent().length };
      }), (use) => use(file));
      if (when !== "after a restart") return asked;
      const later = await played(sender, [], (parts) => Effect.map(answered(parts, asked.arrived), (outcomes) => ({ outcomes, sent: parts.sent().length })), (use) => use(file), "retained");
      return { ...asked, outcomes: later.outcomes, sent: asked.sent + later.sent };
    });
    expect({ isHeld: seen.isHeld, outcomes: seen.outcomes, sent: seen.sent }).toEqual({ isHeld: true, outcomes: ["AttemptHeld", "sent"], sent: 2 });
  });

  const passes = (seconds: number) => Effect.forEach(Array.from({ length: seconds }), () => Effect.andThen(advance(second), Effect.promise(() => Bun.sleep(2))), { discard: true });
  const ended = <A, E>(calls: Fiber.Fiber<A, E>) => Effect.andThen(Effect.whileLoop({ while: () => calls.pollUnsafe() === undefined, body: () => passes(1), step: () => undefined }), Fiber.join(calls));
  const changes = (name: string, intentId: string) => ({ ...sender.input(name), intentId });

  test.each([0, 10])("sends one of two equal changes under new intents at once, %s s apart", async (apartSeconds) => {
    const seen = await played(sender, [[["limits", "classes", "changes", "apartSeconds"], apartSeconds === 0 ? undefined : apartSeconds]], ({ first, sent }) => Effect.gen(function* () {
      yield* first("change", sender.input("before"));
      const calls = yield* Effect.forkChild(Effect.all([first("change", changes("1", "one")), first("change", changes("1", "two"))], { concurrency: "unbounded" }));
      return { outcomes: (yield* ended(calls)).map(tagOf).toSorted(), sent: sent().length };
    }));
    expect(seen).toEqual({ outcomes: ["AttemptHeld", "sent"], sent: 2 });
  });

  test("asks before a change that came while an equal one stood in line, if that one lost its answer", async () => {
    const seen = await played(sender, spaced, ({ first, sent, loses }) => Effect.gen(function* () {
      yield* first("change", sender.input("before"));
      loses();
      const one = yield* Effect.forkChild(first("change", changes("1", "one")));
      yield* passes(3);
      const two = yield* Effect.forkChild(first("change", changes("1", "two")));
      return { outcomes: [yield* ended(one), yield* ended(two)].map(tagOf), sent: sent().length };
    }));
    expect(seen).toEqual({ outcomes: ["OutcomeUnknown", "AttemptOpen"], sent: 2 });
  });

  test.each([0, 10])("sends one copy for two yes to one question at once, %s s apart", async (apartSeconds) => {
    const seen = await played(sender, [[["limits", "classes", "changes", "apartSeconds"], apartSeconds === 0 ? undefined : apartSeconds]], ({ first, sent, loses }) => Effect.gen(function* () {
      loses();
      yield* first("change", sender.input("1"));
      yield* advance(61 * second);
      const question = yield* first("change", changes("1", "question"));
      const yes = { ...sender.input("1"), repeatOf: namedIn(question) };
      const calls = yield* Effect.forkChild(Effect.all([first("change", yes), first("change", yes)], { concurrency: "unbounded" }));
      return { question: tagOf(question), ids: new Set((yield* ended(calls)).map((outcome) => JSON.stringify(outcome).includes("duplicateOf"))).size, sent: sent().length };
    }));
    expect(seen).toEqual({ question: "AttemptOpen", ids: 2, sent: 2 });
  });

  test.each<readonly [string, number, number, "repeatOf" | "intentId"]>([
    ["two yes at once", 0, 0, "repeatOf"],
    ["two yes at once, 10 s apart", 10, 0, "repeatOf"],
    ["a yes while the one before it stands in line", 10, 3, "repeatOf"],
    ["a new intent and a yes at once", 0, 0, "intentId"],
    ["a new intent and a yes at once, 10 s apart", 10, 0, "intentId"],
  ])("says to %s that the copy in question arrived, and sends for the next yes", async (_, apartSeconds, gap, control) => {
    const seen = await played(sender, apartSeconds === 0 ? [] : spaced, ({ first, journal, sent, loses }) => Effect.gen(function* () {
      loses();
      yield* first("change", sender.input("1"));
      yield* advance(61 * second);
      const repeatOf = namedIn(yield* first("change", changes("1", "question")));
      yield* journal.settle(repeatOf, { outcome: "committed", value: null }, "succeeded");
      yield* first("change", sender.input("before"));
      const before = sent().length;
      const yes = { ...sender.input("1"), repeatOf };
      const one = yield* Effect.forkChild(first("change", control === "repeatOf" ? yes : changes("1", "new")));
      yield* passes(gap);
      const two = yield* Effect.forkChild(first("change", yes));
      const outcomes = [yield* ended(one), yield* ended(two)];
      const held = sent().length - before;
      outcomes.push(yield* ended(yield* Effect.forkChild(first("change", yes))));
      return { outcomes: outcomes.map(tagOf), held, sent: sent().length - before };
    }));
    expect(seen).toEqual({ outcomes: ["AttemptHeld", "AttemptHeld", "sent"], held: 0, sent: 1 });
  });

  test("sends one of two equal changes at once if the clock goes back while the second one stands in line", async () => {
    const seen = await played(sender, spaced, ({ first, sent, hangs }) => Effect.gen(function* () {
      const arrive = hangs();
      const one = yield* Effect.forkChild(first("change", changes("1", "one")));
      yield* reached(() => sent().length === 1);
      const two = yield* Effect.forkChild(first("change", changes("1", "two")));
      yield* passes(1);
      yield* TestClock.setTime((yield* Clock.currentTimeMillis) - 20 * second);
      arrive();
      return { outcomes: [yield* ended(one), yield* ended(two)].map(tagOf), sent: sent().length };
    }));
    expect(seen).toEqual({ outcomes: ["sent", "AttemptHeld"], sent: 1 });
  });

  test("sends one of two equal changes at once if the engine ends while the second one stands in line and its call comes again", async () => {
    const [one, two] = [changes("1", "one"), changes("1", "two")];
    const seen = await scratch(async (file) => {
      const before = await played(sender, spaced, ({ first, journal, sent, hangs }) => Effect.gen(function* () {
        const arrive = hangs();
        const engine = yield* Scope.make();
        const arriving = yield* Effect.forkIn(first("change", one), engine);
        yield* reached(() => sent().length === 1);
        yield* Effect.forkIn(first("change", two), engine);
        yield* passes(3);
        arrive();
        const arrived = tagOf(yield* ended(arriving));
        yield* Scope.close(engine, Exit.void);
        return { arrived, waiting: (yield* journal.claims).filter(({ state }) => state === "claimed").length, sent: sent().length };
      }), (use) => use(file));
      const after = await played(sender, spaced, ({ first, sent }) => Effect.gen(function* () {
        yield* advance(30 * second);
        return { again: tagOf(yield* ended(yield* Effect.forkChild(first("change", two)))), sent: sent().length };
      }), (use) => use(file), "retained");
      return { before, after };
    });
    expect(seen).toEqual({ before: { arrived: "sent", waiting: 1, sent: 1 }, after: { again: "AttemptHeld", sent: 0 } });
  });

  test("asks another assistant as well, and holds the answer of the first one once that copy arrived", async () => {
    const seen = await played(sender, [], ({ first, second: other, sent, loses }) => Effect.gen(function* () {
      loses();
      const outcomes = [yield* first("change", sender.input("1"))];
      yield* advance(61 * second);
      outcomes.push(yield* first("change", changes("1", "question")));
      const repeatOf = namedIn(outcomes[1]);
      outcomes.push(yield* other("change", changes("1", "theirs")));
      outcomes.push(yield* other("change", { ...sender.input("1"), repeatOf }));
      yield* advance(second);
      outcomes.push(yield* first("change", { ...sender.input("1"), repeatOf }));
      return { outcomes: outcomes.map(tagOf), sent: sent().length };
    }));
    expect(seen).toEqual({ outcomes: ["OutcomeUnknown", "AttemptOpen", "AttemptOpen", "sent", "AttemptHeld"], sent: 2 });
  });

  test("holds a change under a new intent if another assistant sent it after an own copy was lost", async () => {
    const seen = await played(sender, [], ({ first, second: other, sent, loses }) => Effect.gen(function* () {
      loses();
      yield* first("change", sender.input("1"));
      yield* advance(61 * second);
      const question = yield* other("change", changes("1", "theirs"));
      const outcomes = [question, yield* other("change", { ...sender.input("1"), repeatOf: namedIn(question) })];
      yield* advance(second);
      outcomes.push(yield* first("change", changes("1", "new")));
      return { outcomes: outcomes.map(tagOf), sent: sent().length };
    }));
    expect(seen).toEqual({ outcomes: ["AttemptOpen", "sent", "AttemptHeld"], sent: 2 });
  });

  test("says once that a change arrived that the person was asked about while it was at the site", async () => {
    const seen = await played(sender, [], ({ first, journal, hangs, sent }) => Effect.gen(function* () {
      const arrive = hangs();
      const running = yield* Effect.forkChild(first("change", sender.input("1")));
      yield* reached(() => sent().length === 1);
      const repeatOf = (yield* journal.attemptsOf("account-a", "profile-1", "change", 1))[0]?.attemptId ?? "";
      const again = first("change", { ...sender.input("1"), repeatOf });
      const outcomes = [yield* again];
      arrive();
      outcomes.push(yield* Fiber.join(running));
      for (let call = 0; call < 2; call += 1) outcomes.push(yield* again);
      return { outcomes: outcomes.map(tagOf), sent: sent().length };
    }));
    expect(seen).toEqual({ outcomes: ["AttemptOpen", "sent", "AttemptHeld", "sent"], sent: 2 });
  });

  test("sends one copy for one yes given twice, also if another assistant repeated the same change before", async () => {
    const seen = await played(sender, [], ({ first, second: other, sent }) => Effect.gen(function* () {
      const both = yield* Effect.all([first("change", sender.input("1")), other("change", changes("1", "theirs"))], { concurrency: "unbounded" });
      const repeatOf = both.map(idOf).find((id) => id !== "") ?? "";
      const yes = { ...sender.input("1"), repeatOf };
      yield* advance(second);
      yield* first("change", yes);
      yield* advance(second);
      const before = sent().length;
      const answers = [yield* other("change", yes)];
      yield* advance(second);
      answers.push(yield* other("change", yes));
      return { both: both.map(tagOf).toSorted(), before, more: sent().length - before, answers: answers.map(tagOf) };
    }));
    expect(seen).toEqual({ both: ["AttemptHeld", "sent"], before: 2, ...(kind === "press" ? { more: 0, answers: ["AttemptHeld", "AttemptHeld"] } : { more: 1, answers: ["sent", "sent"] }) });
  });

  test("repeats an own change on purpose, also if it was held for it and another assistant made the change since", async () => {
    const seen = await played(sender, [], ({ first, second: other, sent }) => Effect.gen(function* () {
      const outcomes = yield* Effect.all([first("change", changes("1", "one")), first("change", changes("1", "two"))], { concurrency: "unbounded" });
      const repeatOf = outcomes.map(idOf).find((id) => id !== "") ?? "";
      yield* advance(601 * second);
      outcomes.push(yield* other("change", sender.input("1")));
      yield* advance(601 * second);
      outcomes.push(yield* first("change", { ...sender.input("1"), repeatOf }));
      return { last: outcomes.slice(-2).map(tagOf), sent: sent().length };
    }));
    expect(seen.last).toEqual(kind === "press" ? ["sent", "AttemptHeld"] : ["sent", "sent"]);
  });

  test.each(["repeatOf", "intentId"])("says once that a copy with an unknown outcome arrived after all, before %s sends another one", async (control) => {
    const seen = await played(sender, [], ({ first, journal, sent, loses }) => Effect.gen(function* () {
      loses();
      const outcomes = [yield* first("change", sender.input("1"))];
      const [lost] = yield* journal.attemptsOf("account-a", "profile-1", "change", 1);
      const attempt = lost?.attemptId ?? "";
      yield* advance(61 * second);
      yield* journal.settle(attempt, { outcome: "committed", value: null }, "succeeded");
      for (const intentId of ["next", "after"]) outcomes.push(yield* first("change", control === "repeatOf" ? { ...sender.input("1"), repeatOf: attempt } : changes("1", intentId)));
      return { outcomes: outcomes.map(tagOf), sent: sent().length };
    }));
    expect(seen).toEqual(control === "repeatOf" ? { outcomes: ["OutcomeUnknown", "AttemptHeld", "sent"], sent: 2 } : { outcomes: ["OutcomeUnknown", "AttemptHeld", "AttemptHeld"], sent: 1 });
  });

  test("sends one more copy for the same yes once the site refused the last one, and none for a new intent", async () => {
    const seen = await played(sender, [], ({ first, journal, sent, loses }) => Effect.gen(function* () {
      loses();
      const outcomes = [yield* first("change", sender.input("1"))];
      const newest = Effect.map(journal.attemptsOf("account-a", "profile-1", "change", 1), ([attempt]) => attempt?.attemptId ?? "");
      const repeatOf = yield* newest;
      yield* advance(61 * second);
      loses();
      const yes = Effect.tap(first("change", { ...sender.input("1"), repeatOf }), () => advance(second));
      outcomes.push(yield* yes);
      yield* journal.settle(yield* newest, { outcome: "rejected" }, "platformRefused");
      outcomes.push(yield* first("change", changes("1", "new")), yield* yes, yield* yes);
      return { outcomes: outcomes.map(tagOf), named: namedIn(outcomes[2]) === repeatOf, sent: sent().length };
    }));
    expect(seen).toEqual({ outcomes: ["OutcomeUnknown", "OutcomeUnknown", "AttemptOpen", "sent", "sent"], named: true, sent: 3 });
  });

  const unclear: ReadonlyArray<Reply> = kind === "press" ? ["arrives unseen"] : ["arrives unseen", 500, 503, 422, "is refused"];
  test.each(unclear)("sends nothing more for a yes whose copy may have arrived: %s", async (reply) => {
    const seen = await played(sender, [], ({ first, journal, sent, loses }) => Effect.gen(function* () {
      loses();
      const outcomes = [yield* first("change", sender.input("1"))];
      const [lost] = yield* journal.attemptsOf("account-a", "profile-1", "change", 1);
      const yes = { ...sender.input("1"), repeatOf: lost?.attemptId ?? "" };
      for (const wait of [61 * second, second, 61 * second]) {
        loses(reply);
        yield* advance(wait);
        outcomes.push(yield* first("change", yes));
      }
      return { outcomes: outcomes.map(tagOf), sent: sent().length };
    }));
    expect(seen).toEqual({ outcomes: ["OutcomeUnknown", "OutcomeUnknown", "AttemptOpen", "AttemptOpen"], sent: 2 });
  });

  test("asks again about a second lost copy, also if the clock was set back", async () => {
    const seen = await played(sender, [], ({ first, sent, loses }) => Effect.gen(function* () {
      loses();
      const outcomes = [yield* first("change", sender.input("1"))];
      yield* TestClock.setTime(start - 300 * second);
      for (const intentId of ["question", "yes"]) outcomes.push(yield* first("change", changes("1", intentId)));
      return { outcomes: outcomes.map(tagOf), sent: sent().length };
    }));
    expect(seen).toEqual({ outcomes: ["OutcomeUnknown", "AttemptOpen", "AttemptOpen"], sent: 1 });
  });

  test("makes a change again after another one, a press only after ten minutes", async () => {
    const seen = await played(sender, [], ({ first, sent }) => Effect.gen(function* () {
      const outcomes: string[] = [];
      for (const name of ["1", "2", "1"]) {
        yield* advance(second);
        outcomes.push(tagOf(yield* first("change", changes(name, `${name}-${outcomes.length}`))));
      }
      yield* advance(601 * second);
      outcomes.push(tagOf(yield* first("change", changes("1", "later"))));
      return { outcomes, sent: sent().length };
    }));
    expect(seen).toEqual(kind === "press" ? { outcomes: ["sent", "sent", "AttemptHeld", "sent"], sent: 3 } : { outcomes: ["sent", "sent", "sent", "sent"], sent: 4 });
  });

  test("keeps its one-time value for the copy after a yes, or its recipe is refused", async () => {
    const edits: ReadonlyArray<Edit> = [[[...sender.at, "request", "slots", "once"], { from: "unique", as: "uuid" }], sender.once];
    if (kind === "press" || refusedAt(...sender.edits, ...edits).length > 0) return;
    const values = await played(sender, edits, ({ first, site, loses }) => Effect.gen(function* () {
      loses();
      yield* first("change", sender.input("1"));
      yield* advance(61 * second);
      yield* first("change", { ...sender.input("1"), repeatOf: namedIn(yield* first("change", changes("1", "question"))) });
      return site.sent.map(({ body }) => body["once"]);
    }));
    expect(values).toEqual([expect.any(String), values[0]]);
  });

  test("draws a new value for each change, or its recipe is refused", async () => {
    const edits: ReadonlyArray<Edit> = [[[...sender.at, "request", "slots", "once"], { from: "unique", as: "uuid" }], sender.once];
    if (refusedAt(...sender.edits, ...edits).length > 0) return;
    const drawn = await played(sender, edits, ({ first, site }) => Effect.gen(function* () {
      for (const name of ["1", "2"]) yield* first("change", sender.input(name));
      return new Set(site.sent.map(({ body }) => body["once"]).filter((value) => typeof value === "string")).size;
    }));
    expect(drawn).toBe(2);
  });
});
