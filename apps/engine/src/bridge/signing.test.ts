import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { inspect } from "node:util";
import { LoginAttemptId, type OfferedStep, type WaitEnded } from "@ownmcp.dev/bridge-sdk/attempt";
import type { SiteAddress } from "@ownmcp.dev/bridge-sdk/capabilities";
import { Clock, Deferred, Duration, Effect, Fiber, Logger, Redacted, Scope } from "effect";
import { appOf, isAlive, linesOf, outcomeOf, placeOf, programWith, settled } from "../../test/bridge/worker.ts";
import { canaries } from "../../test/bridge/signing-bridge.ts";
import { scratch } from "../../test/harness.ts";
import type { RunningSignIn, SourceEnd, StepNews, StepOffer } from "../sign-in-steps.ts";
import { limits } from "./limits.ts";
import { memoryKeeper } from "./session.ts";
import { makeSigning } from "./signing.ts";
import { type SignInOptions, startSignIn, startSiteCheck } from "./supervisor.ts";

const address = (query: string) => ({ _tag: "Address" as const, address: Redacted.make(`school-app://done?${query}`) });
const password = { _tag: "Values" as const, values: { user: Redacted.make("person"), password: Redacted.make(canaries.value) } };

const clockThatSkips = (millis: number) =>
  Effect.gen(function* () {
    const live = yield* Clock.Clock;
    const passed = yield* Deferred.make<void>();
    const clock: Clock.Clock = { ...live, currentTimeMillisUnsafe: () => live.currentTimeMillisUnsafe(), currentTimeNanosUnsafe: () => live.currentTimeNanosUnsafe(), currentTimeMillis: live.currentTimeMillis, currentTimeNanos: live.currentTimeNanos, sleep: (duration) => (Duration.toMillis(duration) === millis ? Deferred.await(passed) : live.sleep(duration)) };
    return { clock, pass: Effect.andThen(Deferred.succeed(passed, undefined), live.sleep(Duration.millis(100))) };
  });

const filesIn = (folder: string): readonly string[] => readdirSync(folder, { recursive: true, encoding: "utf8" }).map((name) => path.join(folder, name)).filter((file) => statSync(file).isFile());

const placed = async (options: Partial<SignInOptions> = {}) => {
  const marks = scratch("marks");
  const [starts, mark] = [path.join(marks, "starts"), path.join(marks, "mark")];
  const place = await placeOf([appOf("export default () => null;")], { program: programWith({ bridge: "signing", starts, mark }), ...options });
  const session = memoryKeeper();
  const logs: string[] = [];
  const logger = Logger.layer([Logger.make(({ message, cause }) => void logs.push(`${String(message)}${inspect(cause, { depth: 9 })}`))]);
  const run = <A, E>(work: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(work).pipe(Effect.provide(logger)));
  const start = (script: string) => startSignIn({ ...place.worker, keeper: session.keeper, attempt: LoginAttemptId.make(script) });
  const saved = () => new TextDecoder().decode(session.held().get("session"));
  return { ...place, start, run, logs, saved, starts, pids: () => linesOf(starts).map(Number), notes: () => linesOf(mark) };
};

const offered = (news: StepNews | SourceEnd) => (news._tag === "Offer" ? news : expect.unreachable(`no offer: ${news._tag}`));

const endAfter = (signIn: RunningSignIn, handled?: StepNews): Effect.Effect<SourceEnd> => Effect.flatMap(signIn.next(handled), (news) => (news._tag === "Offer" || news._tag === "Withdrawn" ? endAfter(signIn, news) : Effect.succeed(news)));

const proven: SourceEnd = { _tag: "Proven", identity: { authority: "space-1", subject: "person-1" } };

describe("a sign-in in a worker of its own", () => {
  test("waits for the person longer than a worker may take to start", async () => {
    const { run, start, saved } = await placed();
    const end = await run(
      Effect.gen(function* () {
        const { clock, pass } = yield* clockThatSkips(limits.readyMillis + limits.cleanEndMillis);
        return yield* Effect.gen(function* () {
          const signIn = yield* start("asks");
          const first = offered(yield* signIn.next());
          yield* pass;
          yield* signIn.answer(first.offer, password);
          return yield* signIn.next(first);
        }).pipe(Effect.provideService(Clock.Clock, clock));
      }),
    );
    expect({ end, saved: saved() }).toEqual({ end: proven, saved: `person ${canaries.value}` });
  }, 60_000);

  test("ends if the worker offers nothing within the time for a start", async () => {
    const { run, start } = await placed({ limits: { lockMillis: 0 }, program: { executable: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] } });
    const end = await run(
      Effect.gen(function* () {
        const { clock, pass } = yield* clockThatSkips(limits.readyMillis + limits.cleanEndMillis);
        return yield* Effect.gen(function* () {
          const signIn = yield* start("asks");
          yield* pass;
          return yield* signIn.next();
        }).pipe(Effect.provideService(Clock.Clock, clock));
      }),
    );
    expect(end).toEqual({ _tag: "Stopped" });
  }, 60_000);

  const ends: readonly (readonly [string, SourceEnd])[] = [
    ["limited", { _tag: "Unproven", reason: "RateLimited", retryAfter: Duration.seconds(90) }],
    ["limited-without-time", { _tag: "Unproven", reason: "RateLimited" }],
    ["limited-for-ever", { _tag: "Unproven", reason: "RateLimited" }],
    ["transport", { _tag: "Unproven", reason: "Transport" }],
    ["unauthenticated", { _tag: "Unproven", reason: "Unauthenticated" }],
    ["defect", { _tag: "Stopped" }],
    ["unread-key", { _tag: "Stopped" }],
    ["never-closes", proven],
    ["fails-and-never-closes", { _tag: "Unproven", reason: "Unauthenticated" }],
  ];
  test.each(ends)("that ends as %s says so once its process is gone", async (script, expected) => {
    const { run, start, pids, logs } = await placed();
    const { end, again, alive } = await run(Effect.gen(function* () {
      const signIn = yield* start(script);
      const end = yield* signIn.next();
      return { end, again: yield* signIn.next(), alive: pids().filter(isAlive) };
    }));
    expect({ end, again, alive, started: pids().length }).toEqual({ end: expected, again: expected, alive: [], started: 1 });
    expect(logs.join()).not.toContain("canary");
  }, 60_000);

  test("proves the person also if its scope closes only after the time for a start", async () => {
    const { run, start } = await placed({ limits: { readyMillis: 4_000 } });
    expect(await run(Effect.flatMap(start("never-closes"), ({ next }) => next()))).toEqual(proven);
  }, 60_000);

  test("is over only after a save that was still on its way", async () => {
    const { worker, run } = await placed();
    const session = memoryKeeper();
    const keeper = { ...session.keeper, save: (...given: Parameters<typeof session.keeper.save>) => Effect.delay(session.keeper.save(...given), "1 second") };
    const seen = await run(Effect.gen(function* () {
      const { next } = yield* startSignIn({ ...worker, keeper, attempt: LoginAttemptId.make("saves-beside") });
      const end = yield* next();
      return { end, saved: new TextDecoder().decode(session.held().get("session")) };
    }));
    expect(seen).toEqual({ end: proven, saved: "beside" });
  }, 60_000);

  const causes: readonly Exclude<WaitEnded["cause"], "replaced">[] = ["expired", "cutoff", "refused", "cancelled", "interrupted"];
  test.each(causes)("hears that its wait is over as %s", async (cause) => {
    const { run, start } = await placed();
    const end = await run(Effect.gen(function* () {
      const signIn = yield* start("shows");
      const first = offered(yield* signIn.next());
      yield* signIn.over(first.offer, cause);
      return yield* signIn.next(first);
    }));
    expect(end).toEqual({ _tag: "WaitEnded", cause });
  }, 60_000);

  test("gives the key of its own address to the bridge, and refuses a foreign one", async () => {
    const outcomes = await Promise.all(["state=mine&key=canary-key", "state=other&key=canary-key", "state=mine"].map(async (query) => {
      const { run, start, saved } = await placed();
      const end = await run(Effect.gen(function* () {
        const signIn = yield* start("opens");
        const first = offered(yield* signIn.next());
        yield* signIn.answer(first.offer, address(query));
        return yield* signIn.next(first);
      }));
      return { end, saved: saved() };
    }));
    const refused: (typeof outcomes)[number] = { end: { _tag: "Unproven", reason: "Unauthenticated" }, saved: "" };
    expect(outcomes).toEqual([{ end: proven, saved: canaries.key }, refused, refused]);
  }, 60_000);

  test("keeps the newest offer alone, and drops an answer to the one before it", async () => {
    const { run, start, notes } = await placed();
    const seen = await run(Effect.gen(function* () {
      const signIn = yield* start("renews");
      const first = offered(yield* signIn.next());
      const second = first.offer === 0 ? offered(yield* signIn.next(first)) : first;
      yield* signIn.over(0, "cancelled");
      const interrupted = yield* Effect.timeoutOption(signIn.next(second), "300 millis");
      const isSame = (yield* signIn.next()) === second;
      yield* signIn.over(second.offer, "expired");
      return { offer: second.offer, interrupted: interrupted._tag, isSame, end: yield* signIn.next(second) };
    }));
    expect({ ...seen, notes: notes() }).toEqual({ offer: 1, interrupted: "None", isSame: true, end: { _tag: "WaitEnded", cause: "expired" }, notes: ["signs in renews", "first ended replaced"] });
  }, 60_000);

  test("goes from one way to the other and back as often as the person picks it", async () => {
    const { run, start, saved, notes } = await placed();
    const seen = await run(Effect.gen(function* () {
      const signIn = yield* start("two-ways");
      const steps = [offered(yield* signIn.next())];
      for (const answer of [{ _tag: "Way", way: "number" }, { _tag: "Way", way: "code" }, { _tag: "Way", way: "number" }] as const) {
        const open = steps.at(-1) as StepOffer;
        yield* signIn.answer(open.offer, answer);
        steps.push(offered(yield* signIn.next(open)));
      }
      const last = steps.at(-1) as StepOffer;
      yield* signIn.answer(last.offer, { _tag: "Values", values: { number: Redacted.make("canary-number") } });
      return { steps: steps.map(({ offer, step }) => [offer, Redacted.value(step)._tag]), end: yield* signIn.next(last) };
    }));
    expect({ ...seen, saved: saved(), notes: notes() }).toEqual({
      steps: [[0, "Display"], [1, "Input"], [2, "Display"], [3, "Input"]],
      end: proven,
      saved: "canary-number",
      notes: ["signs in two-ways", "number", "code", "number"],
    });
  }, 60_000);

  test("says when the bridge takes its offer back, and goes on", async () => {
    const { run, start } = await placed();
    const seen = await run(Effect.gen(function* () {
      const signIn = yield* start("used");
      const first = yield* signIn.next();
      const second = yield* signIn.next(first as StepNews);
      yield* signIn.answer(0, password);
      return [first._tag, second, yield* endAfter(signIn, second as StepNews)];
    }));
    expect(seen).toEqual(["Offer", { _tag: "Withdrawn", offer: 0 }, proven]);
  }, 60_000);

  test("ends for an answer of the wrong kind or with other names", async () => {
    const answers = [address("key=x"), { _tag: "Values" as const, values: { user: Redacted.make("person") } }, { _tag: "Way" as const, way: "number" }];
    const ended = await Promise.all(answers.map(async (answer) => {
      const { run, start } = await placed();
      return run(Effect.gen(function* () {
        const signIn = yield* start("asks");
        const first = offered(yield* signIn.next());
        yield* signIn.answer(first.offer, answer);
        return yield* signIn.next(first);
      }));
    }));
    expect(ended).toEqual([{ _tag: "Stopped" }, { _tag: "Stopped" }, { _tag: "Stopped" }]);
  }, 60_000);

  test.each(["shows", "loops"])("is gone with its process once the person cancels it while it %s", async (script) => {
    const { run, start, pids } = await placed({ limits: { cleanEndMillis: 500 } });
    await run(Effect.gen(function* () {
      const signIn = yield* start(script);
      yield* signIn.next();
    }));
    expect({ started: pids().length, alive: pids().filter(isAlive) }).toEqual({ started: 1, alive: [] });
  }, 60_000);

  test("stops when its process dies in the middle of a step", async () => {
    const { run, start, pids } = await placed();
    const end = await run(Effect.gen(function* () {
      const signIn = yield* start("shows");
      const first = offered(yield* signIn.next());
      for (const pid of pids()) process.kill(pid, "SIGKILL");
      const end = yield* signIn.next(first);
      yield* signIn.answer(first.offer, password);
      return [end, yield* signIn.next()];
    }));
    expect(end).toEqual([{ _tag: "Stopped" }, { _tag: "Stopped" }]);
  }, 60_000);

  test("is gone with its process and its folder after the engine was killed while a code is shown", async () => {
    const { installation, release, worker, starts, pids } = await placed();
    const lockFile = path.join(installation, "lock.json");
    writeFileSync(lockFile, JSON.stringify(release.lock));
    const engine = Bun.spawn([process.execPath, path.join(import.meta.dir, "../../test/bridge/worker-engine.ts"), installation, lockFile, starts], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const printed = await engine.stdout.getReader().read();
    const during = pids().filter(isAlive).length;
    engine.kill("SIGKILL");
    await engine.exited;
    const isGone = await settled(() => !pids().some(isAlive));
    await outcomeOf({ ...worker, program: programWith({ bridge: "signing" }) });
    expect({ printed: new TextDecoder().decode(printed.value).trim(), during, isGone, working: readdirSync(worker.workingFolders), account: readdirSync(worker.folders.directory) }).toEqual({ printed: '"Offer"', during: 1, isGone: true, working: [], account: ["writer.lock"] });
  }, 60_000);

  test("leaves no code, link, value, address or session in a log, an error, an argument or a file", async () => {
    const { run, start, logs, installation, worker, saved } = await placed();
    const told: unknown[] = [];
    await run(Effect.gen(function* () {
      for (const [script, answer] of [["asks", password], ["opens", address(`state=mine&key=${canaries.key}`)], ["opens", address(`state=other&key=${canaries.key}`)], ["shows", password]] as const) {
        const signIn = yield* Effect.provideService(start(script), Scope.Scope, yield* Scope.fork(yield* Effect.scope));
        const first = offered(yield* signIn.next());
        told.push(first, yield* signIn.answer(first.offer, answer), script === "shows" ? undefined : yield* signIn.next(first));
      }
    }));
    const spoken = [...logs, inspect(told, { depth: 9 }), JSON.stringify(told), inspect(worker.program)].join("\n");
    const written = filesIn(installation).filter((file) => readFileSync(file, "latin1").includes("canary"));
    expect({ canary: /canary[^ ]*/u.exec(spoken)?.[0], written, hadKey: saved() === canaries.key, logged: logs.length > 0 }).toEqual({ canary: undefined, written: [], hadKey: true, logged: true });
  }, 60_000);
});

describe("an answer that crosses the news of the worker on its way", () => {
  const shown: OfferedStep = { _tag: "Display", place: { device: "this_device", destination: "d", action: "a", outcome: "o" }, code: { qr: canaries.code } };
  const late = [{ _tag: "Answered", offer: 0, answer: password }, { _tag: "WaitOver", offer: 0, cause: "expired" }] as const;

  test.each(late)("as $_tag is dropped for an offer that was taken back", async (frame) => {
    const sent: string[] = [];
    const { signIn, receive } = makeSigning("probe", LoginAttemptId.make("a"), ({ _tag }) => void sent.push(_tag));
    await Effect.runPromise(Effect.gen(function* () {
      yield* Fiber.interrupt(yield* Effect.forkChild(signIn.offer(shown), { startImmediately: true }));
      yield* receive(frame);
    }));
    expect(sent).toEqual(["Offer", "Withdrawn"]);
  });

  test.each(late)("as $_tag leaves the next offer open", async (frame) => {
    const { signIn, receive } = makeSigning("probe", LoginAttemptId.make("a"), () => undefined);
    const ends = await Effect.runPromise(Effect.gen(function* () {
      const first = yield* Effect.forkChild(Effect.flip(signIn.offer(shown)), { startImmediately: true });
      const second = yield* Effect.forkChild(Effect.flip(signIn.offer(shown)), { startImmediately: true });
      yield* receive(frame);
      yield* receive({ _tag: "WaitOver", offer: 1, cause: "cutoff" });
      return [(yield* Fiber.join(first)).cause, (yield* Fiber.join(second)).cause];
    }));
    expect(ends).toEqual(["replaced", "cutoff"]);
  });
});

describe("the check of a site in a worker", () => {
  const site = (name: string) => `https://${name}.invented.example` as SiteAddress;

  const checked = async (options: Partial<SignInOptions> = {}) => {
    const place = await placed(options);
    return { ...place, check: startSiteCheck({ ...place.worker, assets: place.worker.folders.assets }) };
  };

  test("answers one address after the other in one worker without an account", async () => {
    const { run, check, pids, notes, worker, logs } = await checked();
    const answers = await run(Effect.flatMap(check, ({ ask }) => Effect.forEach(["found", "moved", "other", "limited", "found"], (name) => Effect.match(ask(site(name)), { onSuccess: (answer): unknown => answer, onFailure: (error): unknown => (error._tag === "SiteUnchecked" ? { reason: error.reason, retryAfter: error.retryAfter } : error.reason) }))));
    const found = { _tag: "Found", address: site("found"), name: "A school" };
    expect(answers).toEqual([found, { _tag: "Moved", address: site("found") }, { _tag: "OtherSoftware" }, { reason: "RateLimited", retryAfter: Duration.seconds(90) }, found]);
    expect({ workers: pids().length, asked: notes().length, accounts: existsSync(worker.folders.directory), alive: pids().filter(isAlive) }).toEqual({ workers: 1, asked: 5, accounts: false, alive: [] });
    expect(logs.join()).not.toContain("canary");
  }, 60_000);

  test("ends with a fixed fault if the bridge throws", async () => {
    const { run, check } = await checked();
    expect(await run(Effect.flatMap(check, ({ ask }) => Effect.flip(ask(site("defect")))))).toMatchObject({ _tag: "WorkerFailed", reason: "library" });
  }, 60_000);

  test("ends its worker by a cancel in the second request, and sends no third one", async () => {
    const { run, check, notes, pids } = await checked();
    const third = await run(Effect.gen(function* () {
      const { ask } = yield* check;
      yield* ask(site("found"));
      yield* Effect.timeoutOption(ask(site("slow")), "300 millis");
      const isGone = yield* Effect.promise(() => settled(() => !pids().some(isAlive)));
      return { isGone, end: (yield* Effect.flip(ask(site("other"))))._tag };
    }));
    expect({ third, notes: notes(), alive: pids().filter(isAlive) }).toEqual({ third: { isGone: true, end: "WorkerFailed" }, notes: [`asks ${site("found")}`, `asks ${site("slow")}`], alive: [] });
  }, 60_000);

  test.each([["the first", []], ["a later", ["found"]]])("gives %s address a limit", async (_, before) => {
    const { run, check } = await checked({ limits: { siteMillis: 6_000 } });
    const reason = await run(Effect.flatMap(check, ({ ask }) => Effect.andThen(Effect.forEach(before, (name) => ask(site(name))), Effect.flip(ask(site("slow"))))));
    expect(reason).toMatchObject({ _tag: "WorkerFailed", reason: "too late" });
  }, 60_000);
});
