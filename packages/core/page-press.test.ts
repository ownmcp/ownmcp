import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Clock, Effect, Fiber } from "effect";
import type { Edit } from "../format/test/people.ts";
import { AccountPaused, ReplyLost, type Unwanted } from "./executor.ts";
import type { NotSent, Presses, PressSeen, PressVisit } from "./page-press.ts";
import { assistantsOf, compiledWith, idOf, type Input, minute, type Offered, type Outcome, type Parts, reached, second, tagOf } from "./test/changes.ts";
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

type Before = PressSeen["kind"] | "already_applied" | "paused";
type After = "arrives" | "arrives unseen" | "is lost" | "hangs" | "has no proof" | "finds another page" | "shows applied now";

const gone: NotSent = { _tag: "NotPressed" };
const away: PressSeen = { kind: "reply", reply: { status: 302, headers: {}, body: "", redirect: "https://people.example/404" } };
const applied: PressSeen = { kind: "did", did: { state: "already_applied" } };
const seenAs = (before: Exclude<Before, "did" | "paused">): PressSeen => (before === "already_applied" ? applied : before === "reply" ? away : { kind: before });

const offered: Offered = { tools: ["archive_job", "apply", "get_messages"], presses: ["archive", "apply"], reads: ["get_messages"] };
const plain: ReadonlyArray<Edit> = [
  [["presses", "apply", "form"], undefined],
  [["presses", "apply", "submit"], { select: "button", text: ["Send"] }],
  [["presses", "apply", "furtherClasses"], ["reads"]],
  [["tools", "apply", "task", "read"], "get_messages"],
];

const makePage = () => {
  const loaded: PressVisit[] = [];
  const submitted: Array<{ readonly url: string; readonly at: number; readonly notAfter: number }> = [];
  const before: Before[] = [];
  const after: After[] = [];
  const onLoad: Array<() => void> = [];
  const onSubmit: Array<() => void> = [];
  const presses: Presses = (visit, handOver) =>
    Effect.gen(function* () {
      yield* visit.unpaused ?? Effect.void;
      loaded.push(visit);
      onLoad.shift()?.();
      const shown = before.shift() ?? "did";
      if (shown === "paused") return yield* new AccountPaused({ account: visit.account });
      if (shown !== "did") return seenAs(shown);
      const then = after.shift() ?? "arrives";
      let found: PressSeen | undefined;
      let unwanted: Unwanted | undefined;
      const submit = (notAfter: number) =>
        Effect.gen(function* () {
          if (then === "finds another page" || then === "shows applied now") {
            found = then === "shows applied now" ? applied : { kind: "changed" };
            return yield* Effect.fail(gone);
          }
          onSubmit.shift()?.();
          yield* Effect.catchTag(visit.wanted ?? Effect.void, "Unwanted", (failure) => {
            unwanted = failure;
            return Effect.fail(gone);
          });
          if (then !== "is lost") submitted.push({ url: visit.url, at: yield* Clock.currentTimeMillis, notAfter });
          if (then === "hangs") return yield* Effect.never;
          if (then === "is lost" || then === "arrives unseen") return yield* new ReplyLost({ operation: visit.operation });
          return {};
        });
      yield* Effect.catchIf(handOver(submit), (failure): failure is NotSent => failure === gone, () => Effect.void);
      if (unwanted !== undefined) return yield* unwanted;
      if (found !== undefined) return found;
      if (then === "has no proof") return yield* new ReplyLost({ operation: visit.operation });
      return { kind: "did", did: { state: "done" } } satisfies PressSeen;
    });
  return { loaded, submitted, before, after, onLoad, onSubmit, presses };
};

const played = async <A>(use: (parts: Parts & { readonly page: ReturnType<typeof makePage> }) => Effect.Effect<A, unknown>, ...edits: ReadonlyArray<Edit>) => {
  const page = makePage();
  return assistantsOf(scratch, offered, () => page.presses)((parts) => use({ ...parts, page }), ...plain, ...edits);
};

const job = { job: "7", title: "Route Planner" };
const application = { job: "7", title: "Route Planner", answers: { Phone: "1" } };

describe("a press that changes something", () => {
  test("opens the address of the input, names the row and the proof, and is done once the proof is there", async () => {
    const seen = await played(({ page, journal, first }) => Effect.gen(function* () {
      const outcome = yield* first("archive_job", job);
      return { outcome, loaded: page.loaded, submitted: page.submitted, claims: (yield* journal.claims).map(({ outcome: end }) => end).toSorted() };
    }));
    const row = { select: "main li", path: "/jobs/7/" };
    expect({ value: "value" in seen.outcome ? seen.outcome.value : seen.outcome, submitted: seen.submitted.length, claims: seen.claims }).toEqual({ value: { state: "done" }, submitted: 1, claims: ["committed"] });
    expect(seen.loaded).toEqual([expect.objectContaining({ url: "https://people.example/tracker/?stage=saved", row, compare: [{ select: "h3", value: "Route Planner" }], proof: { url: "https://people.example/tracker/?stage=archived&job=7", shows: { row } }, notAfter: start + 55 * second })]);
  });

  test("waits for the tab only as long as 15 s are left for the press and its proof", async () => {
    const [visit] = await played(({ page, first }) => Effect.as(first("archive_job", job), page.loaded));
    expect((visit?.notAfter ?? 0) - (visit?.startBy ?? 0)).toBe(15_000);
  });

  test.each<readonly [Before, string]>([
    ["already_applied", "already_applied"],
    ["absent", "UpstreamChanged"],
    ["changed", "UpstreamChanged"],
    ["several", "UpstreamChanged several"],
    ["draft", "UpstreamChanged draft"],
    ["differs", "RecipientMismatch"],
    ["language", "LanguageUnsupported"],
    ["late", "NetworkUnavailable"],
    ["unread", "NetworkUnavailable"],
    ["reply", "NotFound"],
    ["paused", "AccountPaused"],
  ])("sends nothing if the page is %s, and may be called again at once", async (before, outcome) => {
    const seen = await played(({ page, journal, first }) => Effect.gen(function* () {
      page.before.push(before);
      const outcomes = [yield* first("apply", application), yield* first("apply", application)];
      return { outcomes: outcomes.map(stateOf), submitted: page.submitted.length, claims: (yield* journal.claims).map(({ outcome: end }) => end).toSorted() };
    }));
    expect(seen).toEqual({ outcomes: [outcome, "done"], submitted: 1, claims: ["committed", "not_sent"] });
  });

  test.each<readonly [After, string]>([
    ["finds another page", "UpstreamChanged"],
    ["shows applied now", "already_applied"],
  ])("sends nothing if the page %s right before the last press, and may be called again at once", async (after, outcome) => {
    const seen = await played(({ page, journal, first }) => Effect.gen(function* () {
      page.after.push(after);
      const outcomes = [yield* first("apply", application), yield* first("apply", application)];
      return { outcomes: outcomes.map(stateOf), submitted: page.submitted.length, claims: (yield* journal.claims).map(({ outcome: end }) => end).toSorted() };
    }));
    expect(seen).toEqual({ outcomes: [outcome, "done"], submitted: 1, claims: ["committed", "rejected"] });
  });

  test("presses nothing once the assistant lost its right while the page loaded", async () => {
    const seen = await played(({ page, journal, first, withdraw }) => Effect.gen(function* () {
      page.onLoad.push(withdraw);
      return { outcome: tagOf(yield* first("apply", application)), loaded: page.loaded.length, submitted: page.submitted.length, claims: (yield* journal.claims).map(({ outcome }) => outcome) };
    }));
    expect(seen).toEqual({ outcome: "GrantDenied", loaded: 1, submitted: 0, claims: ["not_sent"] });
  });

  test.each([
    ["while the page loads", "onLoad", "not_sent"],
    ["right before the last press", "onSubmit", "rejected"],
  ] as const)("presses nothing once nobody waits for the call any more %s, and presses once with the next call", async (_, moment, claim) => {
    const seen = await played(({ page, journal, first, waits }) => Effect.gen(function* () {
      page[moment].push(() => waits(false));
      const outcomes = [yield* first("apply", application)];
      const left = { submitted: page.submitted.length, claims: (yield* journal.claims).map(({ outcome }) => outcome) };
      waits(true);
      outcomes.push(yield* first("apply", application));
      return { outcomes: outcomes.map(stateOf), left, submitted: page.submitted.length };
    }));
    expect(seen).toEqual({ outcomes: ["NetworkUnavailable", "done"], left: { submitted: 0, claims: [claim] }, submitted: 1 });
  });

  test("says that a job is not in the list if its row is missing", async () => {
    expect(await played(({ page, first }) => Effect.suspend(() => {
      page.before.push("absent");
      return Effect.map(first("archive_job", job), stateOf);
    }))).toBe("NotFound");
  });

  test("takes two jobs of one list for two changes, and the same job twice for one", async () => {
    const states = await played(({ first }) => Effect.gen(function* () {
      const outcomes = [yield* first("archive_job", job), yield* first("archive_job", { ...job, job: "8" }), yield* first("archive_job", job)];
      return outcomes.map(stateOf);
    }), [["presses", "archive", "repeatable"], undefined]);
    expect(states).toEqual(["done", "done", "AttemptHeld"]);
  });
});

const stateOf = (outcome: Outcome) => {
  if ("value" in outcome && typeof outcome.value === "object" && outcome.value !== null && "state" in outcome.value) return String(outcome.value.state);
  return "page" in outcome && outcome.page !== undefined ? `${tagOf(outcome)} ${outcome.page}` : tagOf(outcome);
};

type Step = { readonly who?: "second"; readonly after?: After; readonly before?: Before; readonly wait?: number; readonly input?: Input; readonly intent?: true };

describe("an application for the same job", () => {
  const steps = (...all: ReadonlyArray<Step>) =>
    played(({ page, first, second: other }) => Effect.gen(function* () {
      const outcomes: Outcome[] = [];
      for (const [index, { who, after, before, wait = 0, input = {}, intent }] of all.entries()) {
        yield* advance(wait);
        if (after !== undefined) page.after.push(after);
        if (before !== undefined) page.before.push(before);
        const earlier = page.submitted.length;
        const fiber = yield* Effect.forkChild((who === "second" ? other : first)("apply", { ...application, ...input, ...(intent === undefined ? {} : { intentId: `intent-${index}` }) }));
        if (after === "hangs") {
          yield* reached(() => page.submitted.length > earlier);
          yield* advance(second);
          yield* Fiber.interrupt(fiber);
          continue;
        }
        outcomes.push(yield* Fiber.join(fiber));
      }
      return { outcomes, states: outcomes.map(stateOf), submitted: page.submitted.length };
    }));

  test.each<readonly [string, ReadonlyArray<Step>, ReadonlyArray<string>, number]>([
    ["with other answers", [{}, { input: { answers: { Phone: "2" } } }], ["done", "AttemptHeld"], 1],
    ["with a new intent", [{}, { intent: true }], ["done", "AttemptHeld"], 1],
    ["from a second assistant", [{}, { who: "second" }], ["done", "AttemptHeld"], 1],
    ["11 min later, when the page shows it", [{}, { wait: 11 * minute, before: "already_applied" }], ["done", "already_applied"], 1],
    ["for another job", [{}, { input: { job: "8" } }], ["done", "done"], 2],
    ["61 s after a lost reply", [{ after: "arrives unseen" }, { wait: 61 * second }], ["OutcomeUnknown", "AttemptOpen"], 1],
    ["61 s after a missing proof", [{ after: "has no proof" }, { wait: 61 * second }], ["OutcomeUnknown", "AttemptOpen"], 1],
    ["61 s after the call ended during the press", [{ after: "hangs" }, { wait: 61 * second }], ["AttemptOpen"], 1],
    ["30 s after a lost reply, with a new intent", [{ after: "arrives unseen" }, { wait: 30 * second, intent: true }], ["OutcomeUnknown", "AttemptOpen"], 1],
    ["after a lost reply and a yes, when the page shows it", [{ after: "arrives unseen" }, { wait: 61 * second, intent: true, before: "already_applied" }], ["OutcomeUnknown", "already_applied"], 1],
    ["after a lost reply and a yes, when the page still takes it", [{ after: "is lost" }, { wait: 61 * second }, { intent: true }], ["OutcomeUnknown", "AttemptOpen", "done"], 1],
  ])("%s", async (_name, all, states, submitted) => {
    const seen = await steps(...all);
    expect({ states: seen.states, submitted: seen.submitted }).toEqual({ states: [...states], submitted });
  });

  test("is pressed once if an assistant repeats its held call with the same intent", async () => {
    const seen = await played(({ page, first, second: other }) => Effect.gen(function* () {
      page.after.push("arrives unseen");
      const outcomes = [yield* first("apply", application)];
      for (const wait of [30 * second, 31 * second]) {
        yield* advance(wait);
        outcomes.push(yield* other("apply", { ...application, intentId: "mine" }));
      }
      return { states: outcomes.map(stateOf), submitted: page.submitted.length };
    }));
    expect(seen).toEqual({ states: ["OutcomeUnknown", "AttemptOpen", "AttemptOpen"], submitted: 1 });
  });

  test("names the tool with the list to an assistant that may use it, else the site", async () => {
    const { outcomes } = await steps({ after: "arrives unseen" }, { wait: 61 * second }, { who: "second" });
    expect(outcomes.slice(1)).toEqual([expect.objectContaining({ look: { tool: "get_messages" } }), expect.objectContaining({ look: {} })]);
  });

  test.each<readonly [string, ReadonlyArray<Edit>]>([
    ["another address", [[["presses", "apply", "path"], "/jobs/view/{job}/"]]],
    ["one more value in the address", [[["presses", "apply", "request", "query"], [{ name: "from", value: "list" }]]]],
  ])("is pressed once if its page has %s in a new version of the recipe", async (_, edits) => {
    const seen = await played(({ page, first, updated }) => Effect.gen(function* () {
      page.after.push("arrives unseen");
      yield* first("apply", application);
      yield* advance(2 * minute);
      return { outcome: tagOf(yield* (yield* updated(...edits))("apply", application)), presses: page.submitted.length };
    }));
    expect(seen).toEqual({ outcome: "AttemptOpen", presses: 1 });
  });

  test("goes out after another change with the same input lost its reply", async () => {
    const seen = await played(({ page, first }) => Effect.gen(function* () {
      page.after.push("arrives unseen");
      return [yield* first("archive_job", job), yield* first("apply", job)].map(tagOf);
    }), [["presses", "apply", "input", "required"], ["job", "title"]], [["presses", "archive", "repeatable"], undefined]);
    expect(seen).toEqual(["OutcomeUnknown", "sent"]);
  });

  test("is pressed once if two assistants call at the same time", async () => {
    const seen = await played(({ page, first, second: other }) => Effect.map(Effect.all([first("apply", application), other("apply", application)], { concurrency: "unbounded" }), (outcomes) => ({ states: outcomes.map(stateOf).toSorted(), submitted: page.submitted.length })));
    expect(seen).toEqual({ states: ["AttemptHeld", "done"], submitted: 1 });
  });
});

describe("the daily limits of a press", () => {
  const left = (before: Before | undefined, after: After | undefined) =>
    played(({ page, first }) => Effect.gen(function* () {
      if (before !== undefined) page.before.push(before);
      if (after !== undefined) page.after.push(after);
      yield* first("apply", application);
      return stateOf(yield* first("archive_job", job));
    }), [["limits", "classes", "changes"], { window: "utcDay", recommended: 1, maximum: 1 }]);

  test.each<readonly [string, Before | undefined, After | undefined, string]>([
    ["a page that already shows the change costs no change", "already_applied", undefined, "done"],
    ["a page that changed before the last press costs no change", undefined, "finds another page", "done"],
    ["a sent change costs one", undefined, undefined, "RateLimited"],
  ])("%s", async (_name, before, after, then) => {
    expect(await left(before, after)).toBe(then);
  });

  test("each loaded page costs one page", async () => {
    const seen = await played(({ page, first }) => Effect.gen(function* () {
      page.before.push("already_applied", "already_applied", "already_applied");
      return [yield* first("apply", application), yield* first("apply", application), yield* first("apply", application)].map(stateOf);
    }), [["limits", "classes", "reads"], { window: "utcDay", recommended: 2, maximum: 2 }]);
    expect(seen).toEqual(["already_applied", "already_applied", "RateLimited"]);
  });
});

describe("a form of a page", () => {
  const phone = { label: "Phone", kind: "text", required: true } as const;
  const withForm = async <A>(use: (parts: Parts & { readonly loaded: ReadonlyArray<PressVisit>; readonly handed: () => number }) => Effect.Effect<A, unknown>, ...edits: ReadonlyArray<Edit>) => {
    const loaded: PressVisit[] = [];
    let handed = 0;
    const presses: Presses = (visit, handOver) =>
      Effect.gen(function* () {
        loaded.push(visit);
        if (visit.press.effect === "read") return { kind: "did", did: { state: "done", fields: [phone] } } satisfies PressSeen;
        if (visit.answers?.["Phone"] === undefined) return { kind: "did", did: { state: "needs_answers", fields: [{ ...phone, problem: "missing" }] } } satisfies PressSeen;
        const written = visit.answers["Phone"].toUpperCase();
        const rewritten = written === visit.answers["Phone"] ? {} : { fields: [{ ...phone, value: written }] };
        yield* handOver(() => Effect.as(Effect.sync(() => void (handed += 1)), rewritten));
        return { kind: "did", did: { state: "done", ...rewritten } } satisfies PressSeen;
      });
    return assistantsOf(scratch, { tools: ["get_form", "apply"], presses: ["readForm", "apply"], reads: ["get_form"] }, () => presses)((parts) => use({ ...parts, loaded, handed: () => handed }), ...edits);
  };
  const open = { job: "7", title: "Route Planner" };

  test("is read with a right to read, and submits nothing", async () => {
    const seen = await withForm(({ first, withdraw, handed }) => Effect.suspend(() => {
      withdraw();
      return Effect.map(first("get_form", open), (outcome) => ({ value: "value" in outcome ? outcome.value : outcome, handed: handed() }));
    }));
    expect(seen).toEqual({ value: { state: "done", fields: [phone] }, handed: 0 });
  });

  test("with an open question sends nothing and names it, and the next call with the answer sends once", async () => {
    const seen = await withForm(({ first, journal, handed }) => Effect.gen(function* () {
      const asked = yield* first("apply", { ...open, intentId: "i-1" });
      const before = { handed: handed(), claims: (yield* journal.claims).map(({ outcome }) => outcome) };
      const answered = { ...open, answers: { Phone: "1" }, intentId: "i-2" };
      const sent = yield* first("apply", answered);
      const again = yield* first("apply", { ...answered, intentId: "i-3" });
      return { asked, before, later: [sent, again].map(stateOf), handed: handed(), claims: (yield* journal.claims).map(({ outcome }) => outcome).toSorted() };
    }));
    expect(seen).toEqual({
      asked: { value: { state: "needs_answers", fields: [{ ...phone, problem: "missing" }] } },
      before: { handed: 0, claims: ["not_sent"] },
      later: ["done", "AttemptHeld"],
      handed: 1,
      claims: ["committed", "not_sent", "not_sent"],
    });
  });

  test("gives the value that the page wrote itself, and keeps it until its account is deleted", async () => {
    const seen = await withForm(({ first, journal }) => Effect.gen(function* () {
      const sent = yield* first("apply", { ...open, answers: { Phone: "ext. 7" } });
      const kept = yield* journal.attemptOf(idOf(sent));
      yield* journal.forget([session.account]);
      const left = yield* journal.attemptOf(idOf(sent));
      return { value: "value" in sent ? sent.value : sent, holds: [kept, left].map((attempt) => JSON.stringify(attempt).includes("EXT. 7")) };
    }));
    expect(seen).toEqual({ value: { state: "done", fields: [{ ...phone, value: "EXT. 7" }] }, holds: [true, false] });
  });

  test("with an open question costs no change", async () => {
    const seen = await withForm(({ first }) => Effect.gen(function* () {
      return [yield* first("apply", open), yield* first("apply", application), yield* first("apply", { ...application, job: "8" })].map(stateOf);
    }), [["limits", "classes", "changes"], { window: "utcDay", recommended: 1, maximum: 1 }]);
    expect(seen).toEqual(["needs_answers", "done", "RateLimited"]);
  });

  test.each<readonly [string, Input, Pick<PressVisit, "answers" | "keepsBox">]>([
    ["the answers and the box that stays ticked", { answers: { Phone: "1", Notes: "" }, follow: true }, { answers: { Phone: "1", Notes: "" }, keepsBox: true }],
    ["no box if the input leaves it out", { answers: {} }, { answers: {} }],
    ["no box if the input says no", { follow: false }, {}],
  ])("gets %s", async (_name, input, given) => {
    const [visit] = await withForm(({ first, loaded }) => Effect.as(first("apply", { ...open, ...input }), loaded));
    expect({ ...(visit?.answers === undefined ? {} : { answers: visit.answers }), ...(visit?.keepsBox === undefined ? {} : { keepsBox: visit.keepsBox }) }).toEqual(given);
  });
});

test("every tool that changes something says so and takes an intent, and no other does", () => {
  const { definitions: tools } = compiledWith({ tools: ["send_message", "reply", "invite", "accept", "dismiss_job", "archive_job", "apply", "get_form", "get_messages", "get_person"], presses: ["archive", "readForm", "apply"], reads: [] });
  const changing = tools.filter((tool) => !tool.annotations.readOnlyHint && tool.annotations.destructiveHint && "journaled" in tool && tool.journaled === true).map(({ name }) => name);
  expect({ changing: changing.toSorted(), reading: tools.filter(({ annotations }) => annotations.readOnlyHint).map(({ name }) => name).toSorted() }).toEqual({
    changing: ["accept", "apply", "archive_job", "dismiss_job", "invite", "reply", "send_message"],
    reading: ["get_form", "get_messages", "get_person"],
  });
});
