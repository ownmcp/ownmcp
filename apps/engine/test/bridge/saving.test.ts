import { describe, expect, test } from "bun:test";
import path from "node:path";
import { MessageId } from "@ownmcp.dev/bridge-sdk/identity";
import { Effect, Fiber, Latch, Result } from "effect";
import type { BridgeNews, Intake } from "../../src/bridge/intake-commit.ts";
import type { BridgeCalls } from "../../src/bridge/remote.ts";
import { concealed, created, deleted, edited, text } from "./changes.ts";
import { endsBefore, scratch } from "./folder.ts";
import { batch, coverage, news, page, question, step } from "./intake-desk.ts";
import { notes, plans, type ReportingEngine, reportingEngine, type ReportingOptions, reportingPlace } from "./reporting.ts";
import type { Plan } from "./reporting-bridge.ts";
import { carrierWith } from "./saved.ts";
import { isAlive, linesOf, settled } from "./worker.ts";

const placeWith = async (plan?: Partial<Plan>) => {
  const root = scratch("reporting");
  await reportingPlace(root, plan);
  const engine = async (options?: ReportingOptions) => {
    const started = await reportingEngine(root, options);
    endsBefore(root, started.close);
    return started;
  };
  const during = async <A>(use: (engine: ReportingEngine) => Promise<A>, options?: ReportingOptions) => {
    const started = await engine(options);
    try {
      return await use(started);
    } finally {
      await started.close();
    }
  };
  return { root, engine, during, plan: (next: Partial<Plan>) => plans(root, next), notes: () => notes(root) };
};

const numbers = (count: number) => Array.from({ length: count }, (_, index) => `n${index + 1}`);

const idsOf = (held: ReadonlyArray<string>) => held.map((line) => line.slice(0, line.indexOf("@"))).toSorted((one, other) => Number(one.slice(1)) - Number(other.slice(1)));

const isTold = (place: { readonly notes: () => ReadonlyArray<string> }) => settled(() => place.notes().includes("told"));

const withHeldPage = () => {
  const reached = Latch.makeUnsafe();
  const open = Latch.makeUnsafe();
  const around = (intake: Intake): Intake => ({ ...intake, answers: (...given) => Effect.sync(() => reached.openUnsafe()).pipe(Effect.andThen(open.await), Effect.andThen(intake.answers(...given))) });
  return { around, reached: () => Effect.runPromise(reached.await), open: () => void open.openUnsafe() };
};

const readsPage = ({ history }: BridgeCalls) => (history === undefined ? Effect.die(new Error("no history")) : Effect.result(history(question("q1"))));

const asksPage = ({ use }: ReportingEngine) => use(readsPage);

const readsById = ({ use }: ReportingEngine, id: string) =>
  use(({ fetchMessage }) =>
    fetchMessage === undefined
      ? Effect.die(new Error("no read by id"))
      : Effect.match(fetchMessage(question("q1").thread, MessageId.make(id)), { onSuccess: (message) => (message.contentState === "normal" ? message.text : message.contentState), onFailure: (failure) => ("reason" in failure ? failure.reason._tag : failure._tag) }),
  );

const shownIn = (answer: Awaited<ReturnType<typeof asksPage>>) => {
  if (Result.isFailure(answer)) return "reason" in answer.failure ? answer.failure.reason._tag : answer.failure._tag;
  return answer.success._tag === "Page" ? answer.success.rows.map((message) => (message.contentState === "normal" ? `${message.id} ${message.text}` : message.id)) : answer.success._tag;
};

describe("a message that the person deleted", () => {
  test("is in no page that the bridge answers afterwards, and in no store", async () => {
    const { engine } = await placeWith();
    const running = await engine();
    await running.prepares(page([text("one", "Gone"), text("two", "Kept")]), batch([deleted("one")]));
    expect({ shown: shownIn(await asksPage(running)), held: await running.held() }).toEqual({ shown: ["two Kept"], held: ['two@garden "Kept"'] });
  }, 60_000);

  test("leaves the store also when its page came just before the deletion", async () => {
    const place = await placeWith();
    const { around, reached, open } = withHeldPage();
    const running = await place.engine({ around });
    await running.prepares(page([text("one", "Gone"), text("two", "Kept")]));
    const answer = asksPage(running);
    await reached();
    const told = running.tell(batch([deleted("one")]));
    const isSent = await isTold(place);
    open();
    await Promise.all([answer, told]);
    expect({ isSent, held: await running.held() }).toEqual({ isSent: true, held: ['two@garden "Kept"'] });
  }, 60_000);
});

describe("a message that the bridge still has is not found by its id", () => {
  const cases: ReadonlyArray<readonly [string, ReadonlyArray<BridgeNews>]> = [
    ["when the person deleted it", [batch([created(text("one", "First"))]), batch([deleted("one")])]],
    ["when it could be opened once", [batch([concealed("one", "view_once")])]],
  ];
  test.each(cases)("%s", async (_, events) => {
    const running = await (await placeWith()).engine();
    await running.prepares(page([text("one", "First"), text("two", "Second")]));
    await running.tell(...events);
    expect([await readsById(running, "one"), await readsById(running, "two")]).toEqual(["NotFound", "Second"]);
  }, 60_000);
});

describe("the end of a history that arrives after its call", () => {
  const end = news({ _tag: "HistoryDone", request: "q1", more: "no", coverage: coverage({ since: "09:00", until: "11:00" }) });

  test("claims its time when the call was answered with a later end", async () => {
    const running = await (await placeWith()).engine();
    await running.prepares({ _tag: "Pending", request: question("q1").id });
    const shown = shownIn(await asksPage(running));
    await running.tell(end);
    await running.settles();
    expect({ shown, ranges: (await running.ranges()).length }).toEqual({ shown: "Pending", ranges: 1 });
  }, 60_000);

  test("claims none when the call was cancelled", async () => {
    const place = await placeWith();
    const running = await place.engine();
    await running.settles();
    const call = Effect.runFork(Effect.scoped(Effect.flatMap(running.pool.connection("account-1"), readsPage)));
    const isAsked = await settled(() => place.notes().includes("asked for a page"));
    await Effect.runPromise(Fiber.interrupt(call));
    await running.tell(end);
    await running.settles();
    expect({ isAsked, ranges: await running.ranges() }).toEqual({ isAsked: true, ranges: [] });
  }, 60_000);
});

test("a page of 1,200 messages is in the store before an edit that the bridge reports right behind it", async () => {
  const place = await placeWith();
  const { around, reached, open } = withHeldPage();
  const running = await place.engine({ around });
  await running.prepares(page(numbers(1_200).map((id) => text(id, "First"))));
  const answer = asksPage(running);
  await reached();
  const told = running.tell(batch([edited("n1", "Second", { at: "10:01" })]));
  const isSent = await isTold(place);
  open();
  const [shown] = await Promise.all([answer, told]);
  const held = await running.held();
  expect({ isSent, shown: shownIn(shown).length, held: held.length, edited: held.filter((line) => line.includes("Second")) }).toEqual({ isSent: true, shown: 1_200, held: 1_200, edited: ['n1@garden "Second"'] });
}, 120_000);

const killedEngine = async (root: string, rule: Plan["rule"], last: number, moment: "before" | "after") => {
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "intake-commit-child.ts"), root, rule, `${last}`, moment], { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  const [errors, code] = await Promise.all([child.stderr.text(), child.exited]);
  const isKilled = child.signalCode === "SIGKILL" || (process.platform === "win32" && code !== 0);
  if (!isKilled) throw new Error(`The engine was not killed: ${errors}`);
  await settled(() => !linesOf(path.join(root, "starts")).map(Number).some(isAlive));
};

describe("the kill of an engine", () => {
  test.each([
    ["before", 2],
    ["after", 3],
  ] as const)("%s the commit of a message loses none, and the bridge goes on behind the last one that is saved", async (moment, saved) => {
    const place = await placeWith({ messages: 5 });
    await killedEngine(place.root, "checkpointed", 3, moment);
    const after = await place.during(async ({ settles, held, lost }) => {
      await settles();
      return { ids: idsOf(await held()), lost: await lost() };
    });
    expect({ after, starts: place.notes().filter((note) => note.startsWith("goes on")) }).toEqual({ after: { ids: numbers(5), lost: [] }, starts: ["goes on behind nothing", `goes on behind ${saved}`] });
  }, 60_000);
});

const held = 10;

const endsSoon = { limits: { cleanEndMillis: 1_000 } };

const withHeldNews = () => {
  const reached = Latch.makeUnsafe();
  let taken = 0;
  const around = (intake: Intake): Intake => ({
    ...intake,
    takes: (news, isCurrent) => {
      taken += 1;
      if (taken <= held) return intake.takes(news, isCurrent);
      reached.openUnsafe();
      return Effect.never;
    },
  });
  return { around, reached: () => Effect.runPromise(reached.await) };
};

describe("a bridge that forgets what it has handed over", () => {
  const early = { rule: "acknowledged_early" } as const;
  const gapOf = "everywhere message+thread";
  const ends: ReadonlyArray<readonly [string, Partial<Plan>, (place: Awaited<ReturnType<typeof placeWith>>) => Promise<unknown>]> = [
    ["a clean end", {}, async ({ during }) => {
      const { around, reached } = withHeldNews();
      await during(reached, { ...early, around, ...endsSoon });
    }],
    ["a clean end before it was ready", { connects: "quietly" }, async ({ during }) => {
      const { around, reached } = withHeldNews();
      await during(reached, { ...early, around, ...endsSoon });
    }],
    ["a crash of its worker", {}, async ({ during }) => {
      const { around, reached } = withHeldNews();
      await during(async ({ pids }) => {
        await reached();
        for (const pid of pids()) process.kill(pid, "SIGKILL");
        await settled(() => !pids().some(isAlive));
      }, { ...early, around, ...endsSoon });
    }],
    ["a kill of the engine", {}, ({ root }) => killedEngine(root, "acknowledged_early", held, "after")],
  ];
  test.each(ends)("has one gap after %s, and each saved message is still there", async (_, plan, end) => {
    const place = await placeWith({ ...early, messages: 100, ...plan });
    await end(place);
    const after = await place.during(async ({ settles, held: ids, lost }) => {
      await settles();
      return { ids: idsOf(await ids()), lost: await lost() };
    }, early);
    expect(after.ids.slice(0, held)).toEqual(numbers(held));
    expect({ isShort: after.ids.length < 100, lost: after.lost }).toEqual({ isShort: true, lost: [gapOf] });
  }, 60_000);

  test("has a gap for a run, and none for a start that never connected", async () => {
    const place = await placeWith({ ...early, connects: "never" });
    const failsToStart = () => place.during(({ starts }) => starts, early);
    const lostAfter = async (...runs: ReadonlyArray<() => Promise<unknown>>) => {
      for (const run of runs) await run();
      return place.during(({ lost }) => lost(), early);
    };
    const connects = () => place.during(({ settles }) => settles(), early);
    const before = await lostAfter(failsToStart, failsToStart, failsToStart);
    place.plan({ ...early });
    await connects();
    place.plan({ ...early, connects: "never" });
    const afterRun = await lostAfter(failsToStart, failsToStart, failsToStart);
    place.plan({ ...early, connects: "too late" });
    await place.during(({ starts }) => starts, { ...early, limits: { readyMillis: 4_000 } });
    place.plan({ ...early, connects: "never" });
    const afterLateStart = await lostAfter(failsToStart, failsToStart);
    expect({ before, afterRun, afterLateStart }).toEqual({ before: [], afterRun: [gapOf], afterLateStart: [gapOf, gapOf] });
  }, 120_000);
});

test("a bridge hands over 64 messages beyond the saved ones, and the next one waits", async () => {
  const place = await placeWith({ messages: 100 });
  const { around, reached } = withHeldNews();
  const running = await place.engine({ around, ...endsSoon });
  await reached();
  const handedOver = () => place.notes().filter((note) => note === "handed over").length;
  await settled(() => handedOver() > held + 64);
  const told = running.tell().catch(() => undefined);
  const isSent = await isTold(place);
  const count = handedOver();
  await running.close();
  await told;
  expect({ isSent, count }).toEqual({ isSent: true, count: held + 64 + 1 });
}, 60_000);

test("a bridge that can repeat what was not saved has no gap after a clean end, and every message", async () => {
  const place = await placeWith({ messages: 100 });
  const { around, reached } = withHeldNews();
  await place.during(reached, { around, ...endsSoon });
  const after = await place.during(async ({ settles, held: ids, lost }) => {
    await settles();
    return { ids: idsOf(await ids()), lost: await lost() };
  });
  expect(after).toEqual({ ids: numbers(100), lost: [] });
}, 60_000);

const refusals = {
  "the disk is full": { message: "database or disk is full", code: 13 },
  "the store is locked": { message: "database is locked", code: 5 },
};

const refusingOnce = ({ message, code }: { readonly message: string; readonly code: number }) => {
  let isRefusing = false;
  const carrier = carrierWith((text, run) => {
    if (!isRefusing || text !== "COMMIT") return run();
    isRefusing = false;
    throw Object.assign(new Error(message), { code, extendedCode: code, errno: code, operation: "step" });
  });
  return { carrier, arm: () => void (isRefusing = true) };
};

const endsOf = ({ logs }: ReportingEngine) => logs.filter((line) => line.includes(" ended: ")).map((line) => line.slice(line.indexOf("ended: ")));

describe("a worker ends, and the next one goes on behind what is saved,", () => {
  test.each(Object.entries(refusals))("when %s", async (_, refusal) => {
    const place = await placeWith({ messages: 5 });
    const { carrier, arm } = refusingOnce(refusal);
    let taken = 0;
    const around = (intake: Intake): Intake => ({
      ...intake,
      takes: (news: BridgeNews, isCurrent) => {
        taken += 1;
        if (taken === 3) arm();
        return intake.takes(news, isCurrent);
      },
    });
    const running = await place.engine({ carrier, around, restartMillis: 20 });
    void running.starts;
    await settled(() => place.notes().filter((note) => note.startsWith("goes on")).length === 2);
    await running.settles();
    expect({ ends: endsOf(running), starts: place.notes().filter((note) => note.startsWith("goes on")), ids: idsOf(await running.held()) }).toEqual({ ends: ["ended: intake"], starts: ["goes on behind nothing", "goes on behind 2"], ids: numbers(5) });
  }, 60_000);

  test("when its bridge leaves out a step", async () => {
    const place = await placeWith({ messages: 2 });
    const running = await place.engine({ restartMillis: 20 });
    await running.settles();
    const told = running.tell(batch([], { checkpoint: step("5", "6") })).then(() => "answered", () => "not answered");
    await settled(() => place.notes().filter((note) => note.startsWith("goes on")).length === 2);
    await running.settles();
    expect({ told: await told, ends: endsOf(running), starts: place.notes().filter((note) => note.startsWith("goes on")) }).toEqual({ told: "not answered", ends: ["ended: intake"], starts: ["goes on behind nothing", "goes on behind 2"] });
  }, 60_000);

  test("when the disk is full under a page, which no caller gets", async () => {
    const place = await placeWith({ messages: 2 });
    const { carrier, arm } = refusingOnce(refusals["the disk is full"]);
    const around = (intake: Intake): Intake => ({ ...intake, answers: (...given) => Effect.andThen(Effect.sync(arm), intake.answers(...given)) });
    const running = await place.engine({ carrier, around, restartMillis: 20 });
    await running.prepares(page([text("n3", "Number 3")]));
    const shown = shownIn(await asksPage(running));
    await settled(() => place.notes().filter((note) => note.startsWith("goes on")).length === 2);
    await running.settles();
    expect({ shown, ends: endsOf(running), starts: place.notes().filter((note) => note.startsWith("goes on")), ids: idsOf(await running.held()) }).toEqual({ shown: "Transport", ends: ["ended: intake"], starts: ["goes on behind nothing", "goes on behind 2"], ids: numbers(2) });
  }, 60_000);
});

test("nothing is written for an account that is disconnected while a message waits for the store", async () => {
  const place = await placeWith({ messages: 1 });
  const reached = Latch.makeUnsafe();
  const open = Latch.makeUnsafe();
  let isHeld = false;
  const around = (intake: Intake): Intake => ({ ...intake, takes: (news, isCurrent) => Effect.andThen(Effect.sync(() => void (isHeld = true)), intake.takes(news, isCurrent)) });
  const running = await place.engine({
    around,
    aroundStore: (mirror) => ({ ...mirror, atomically: (work) => (isHeld ? Effect.uninterruptible(Effect.sync(() => reached.openUnsafe()).pipe(Effect.andThen(open.await), Effect.andThen(mirror.atomically(work)))) : mirror.atomically(work)) }),
  });
  void running.starts;
  await Effect.runPromise(reached.await);
  const gone = Effect.runPromise(running.pool.retire("account-1"));
  await settled(() => !running.pids().some(isAlive));
  open.openUnsafe();
  await gone;
  expect(await running.held()).toEqual([]);
}, 60_000);
