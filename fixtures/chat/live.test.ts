import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { RequestRefused } from "@ownmcp.dev/bridge-sdk";
import type { OfferedStep } from "@ownmcp.dev/bridge-sdk/attempt";
import { BridgeEvent, type Connection } from "@ownmcp.dev/bridge-sdk/connect";
import { DateTime, Effect, Exit, Fiber, Option, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";
import { type Action, casesOf, declaredNetwork, factsShown, type Facts, isInCheckout, notedConnection, ofOurs, openLog, openPace, recordedRun, recordingIn, type Run, sessionInMemory, shownCodes, Stopped, temporaryFolder } from "./live.ts";
import { openedRecording } from "./recording.ts";

const mark = "Zyxwv Qwertzuiop";

const { platform, cases } = casesOf("line");

const library = { name: "@invented/library", version: "1.2.3" };

const rules = { SessionEnded: { fields: { code: { codes: ["NOT_AUTHORIZED_DEVICE"] } } }, MessageSent: { fields: { text: "kind" } } } as const;

const eventOf = Schema.decodeUnknownSync(BridgeEvent);

const signedOut = eventOf({ _tag: "Health", state: "signed_out" });

const ended = "second-session-replaces";

const ran = async (run: (held: Run, told: Array<string>) => Effect.Effect<void, unknown>, answers: ReadonlyArray<string>, isTerminal = true, leaving: AbortSignal = new AbortController().signal, whileAsked = () => {}) => {
  const told: Array<string> = [];
  const questions: Array<string> = [];
  const saved: Array<string> = [];
  const left = [...answers];
  const terminal = {
    isTerminal,
    leaving,
    tell: (line: string) => void told.push(line),
    atEnd: () => {},
    show: () => {},
    ask: async (question: string) => {
      questions.push(question);
      whileAsked();
      return left.shift() ?? "";
    },
  };
  const end = await Effect.runPromiseExit(recordedRun({ terminal, platform, library, rules, cases, place: "recordings/line-1.json", save: (text) => void saved.push(text) }, (held) => run(held, told)));
  return { told, questions, saved, end };
};

const counted = () => {
  const count = { runs: 0 };
  const acted = ({ action }: Run, more: Partial<Action> = {}) => action({ title: "One", does: "Does it.", ...more }, Effect.sync(() => [{}, (count.runs += 1)] as const));
  return { count, acted };
};

describe("an action", () => {
  test.each(["", "ok", "Ok", "yes", "OK OK", "SAVE"])("does nothing after %p", async (answer) => {
    const { count, acted } = counted();
    const { told } = await ran((held) => Effect.asVoid(acted(held)), [answer]);
    expect([count.runs, told]).toEqual([0, ["\nOne\n  Does it.", "  Left out.", "\nThe run recorded nothing."]]);
  });

  test("runs once for its OK, and the next one waits for its own", async () => {
    const { count, acted } = counted();
    await ran((held) => Effect.asVoid(Effect.andThen(acted(held), acted(held))), ["OK", "no"]);
    expect(count.runs).toBe(1);
  });

  test("waits for another OK before it repeats a case that lacks a step", async () => {
    const runOf = (answers: ReadonlyArray<string>) => {
      const { count, acted } = counted();
      return ran((held) => Effect.asVoid(acted(held, { cases: [ended] })), answers).then(({ questions }) => [count.runs, questions.length]);
    };
    expect([await runOf(["OK"]), await runOf(["OK", "OK"]), await runOf(["OK", "OK", "OK", "OK", "OK"])]).toEqual([[1, 2], [2, 3], [3, 3]]);
  });

  test("repeats the cases that lack a step alone", async () => {
    let times = 0;
    const { told, saved } = await ran(
      ({ action, note }) =>
        Effect.asVoid(
          action({ title: "Two", does: "Ends.", cases: [ended, "token-renewal-without-an-answer"] }, Effect.sync(() => {
            times += 1;
            if (times === 1) note.service("SessionEnded", { code: "NOT_AUTHORIZED_DEVICE" });
            if (times === 1) note.event(signedOut);
            if (times === 2) note.service("TokenEnds", { answer: "lost" });
            return [{}, undefined] as const;
          })),
        ),
      ["OK", "OK", "SAVE"],
    );
    expect(told.filter((line) => line.endsWith("recorded"))).toEqual([`  ${ended}: recorded`, `  ${ended}: recorded`, "  token-renewal-without-an-answer: recorded"]);
    const { recording, problems } = openedRecording(saved[0] ?? "", { platform, library, rules, cases: new Set(cases.map(({ id }) => id)) });
    expect([Object.keys(recording?.cases ?? {}), problems]).toEqual([[ended, "token-renewal-without-an-answer"], []]);
  });

  test("records a case only if its facts prove it, and a later try can", async () => {
    const shown = [false, true];
    const tried = (answers: ReadonlyArray<string>) => {
      const left = [...shown];
      return ran(
        ({ action, note }) =>
          Effect.asVoid(
            action({ title: "One", does: "Ends.", cases: [ended], proves: ({ isSo }) => isSo === true }, Effect.sync(() => {
              note.service("SessionEnded", { code: "NOT_AUTHORIZED_DEVICE" });
              note.event(signedOut);
              return [{ isSo: left.shift() ?? false }, undefined] as const;
            })),
          ),
        answers,
      );
    };
    const [once, twice] = [await tried(["OK", "", "SAVE"]), await tried(["OK", "OK", "SAVE"])];
    expect([once.saved, once.told]).toEqual([[], expect.arrayContaining([`  ${ended}: this step did not show it`])]);
    expect([twice.saved.length, twice.told]).toEqual([1, expect.arrayContaining([`  ${ended}: recorded`])]);
  });

  test("records no case with facts to prove if it fails at its end", async () => {
    const { saved } = await ran(
      ({ action, note }) =>
        Effect.asVoid(action({ title: "One", does: "Ends.", cases: [ended], proves: () => true }, Effect.andThen(Effect.sync(() => (note.service("SessionEnded", { code: "NOT_AUTHORIZED_DEVICE" }), note.event(signedOut))), Effect.fail("late") as Effect.Effect<readonly [Facts, undefined], string>))),
      ["OK", "SAVE"],
    );
    expect(saved).toEqual([]);
  });

  test("is offered once if its facts rule out another time", async () => {
    const { count, acted } = counted();
    const { questions } = await ran((held) => Effect.asVoid(acted(held, { cases: [ended], repeats: () => false })), ["OK", "OK"]);
    expect([count.runs, questions.length]).toEqual([1, 1]);
  });

  test.each([[true, 2], [false, 1]])("decides with the name of a failure whether another time is offered: %p", async (again, times) => {
    const names: Array<unknown> = [];
    const repeats = ({ failed }: Facts) => (names.push(failed), again);
    const { questions } = await ran(({ action }) => Effect.asVoid(action({ title: "One", does: "Fails.", cases: [ended], repeats }, Effect.fail(new Stopped({ why: "nobody_scanned" })) as Effect.Effect<readonly [Facts, undefined], Stopped>)), ["OK"]);
    expect([names, questions.length]).toEqual([["nobody_scanned"], times]);
  });

  test("records nothing before its OK and after its end", async () => {
    const { saved } = await ran(
      (held) =>
        Effect.gen(function* () {
          held.note.event(signedOut);
          yield* held.action({ title: "One", does: "Ends.", cases: [ended] }, Effect.sync(() => [{}, held.note.service("SessionEnded", { code: mark })] as const));
          held.note.event(signedOut);
        }),
      ["OK", "", "SAVE"],
    );
    expect(JSON.parse(saved[0] ?? "").cases).toEqual({ [ended]: [{ at: expect.any(Number), service: "SessionEnded", saw: { code: "unlisted" } }] });
  });

  test("goes on after a failure, and shows its name from the closed list", async () => {
    const fails = (failure: unknown) => ran(({ action }) => Effect.asVoid(action({ title: "One", does: "Fails." }, Effect.andThen(Effect.fail(failure), Effect.succeed([{}, undefined] as const)))), ["OK"]).then(({ told }) => JSON.parse(told[1] ?? "").failed);
    expect(await Promise.all([new Stopped({ why: "no_session" }), { _tag: mark }, new Error(mark), mark].map(fails))).toEqual(["no_session", "unlisted", "unlisted", "unlisted"]);
    const { told } = await ran(({ action }) => Effect.asVoid(action({ title: "One", does: "Breaks." }, Effect.die(new Error(mark)))), ["OK"]);
    expect(told.join("\n")).not.toContain("Zyxwv");
  });

  test("says how many rows it could not record", async () => {
    const broken = { get code(): string {
      throw new Error(mark);
    } };
    const { told } = await ran(({ action, note }) => Effect.asVoid(action({ title: "One", does: "Ends.", cases: [ended] }, Effect.sync(() => [{}, note.service("SessionEnded", broken)] as const))), ["OK"]);
    expect(JSON.parse(told[1] ?? "").rowsLost).toBe(1);
  });
});

test.each([
  [["yes"], true, 1],
  [["No"], false, 1],
  [["", "ja", "yes.", " YES "], true, 4],
] as const)("a question is asked until its answer is yes or no: %j", async (answers, shown, times) => {
  const seen: Array<boolean> = [];
  const { questions } = await ran(({ sees }) => Effect.map(sees("Is it there?"), (answer) => void seen.push(answer)), answers);
  expect([seen, questions]).toEqual([[shown], Array.from({ length: times }, () => "Is it there? Type yes or no.")]);
});

test("facts are flags, small numbers and words of the closed list", () => {
  const shows = { isHere: "flag", count: "count", outcome: { codes: ["Submitted"] }, words: { codes: ["a"] }, absent: "flag" } as const;
  const facts: Facts = { isHere: true, count: 1.26, outcome: "Submitted", words: ["a", mark], [mark]: mark };
  expect(factsShown(shows, facts)).toEqual({ isHere: true, count: 1.3, outcome: "Submitted", words: ["a", "unlisted"] });
  expect(factsShown(shows, { isHere: mark, count: 4_915_123_456_789, outcome: mark, words: Array.from({ length: 30 }, () => "a") })).toEqual({ isHere: "unlisted", count: "unlisted", outcome: "unlisted", words: Array.from({ length: 10 }, () => "a") });
  expect(factsShown(shows, { count: Number.NaN })).toEqual({ count: "unlisted" });
});

describe("the recording", () => {
  const recorded = ({ action, note }: Run) =>
    Effect.asVoid(
      action({ title: "One", does: "Ends.", cases: [ended] }, Effect.sync(() => {
        note.service("SessionEnded", { code: "NOT_AUTHORIZED_DEVICE", [mark]: mark });
        note.event(signedOut);
        return [{}, undefined] as const;
      })),
    );

  test("is shown whole before SAVE, and saved as it was shown", async () => {
    const { told, questions, saved } = await ran(recorded, ["OK", "SAVE"]);
    expect(saved).toHaveLength(1);
    expect(told).toContain(`\n${saved[0]}`);
    expect(questions.at(-1)).toBe(`Type SAVE to write these ${(saved[0] ?? "").trimEnd().split("\n").length} lines to recordings/line-1.json. Anything else drops them.`);
    expect([...told, ...saved].join("\n")).not.toContain("Zyxwv");
  });

  test.each(["", "save", "OK", "yes"])("is dropped after %p", async (answer) => {
    expect((await ran(recorded, ["OK", answer])).saved).toEqual([]);
  });

  test("is offered after a run that failed, which still fails", async () => {
    const { saved, end } = await ran((held) => Effect.andThen(recorded(held), new Stopped({ why: "no_session" })), ["OK", "SAVE"]);
    expect([saved.length, Option.getOrUndefined(Exit.findErrorOption(end))]).toEqual([1, new Stopped({ why: "no_session" })]);
  });

  test("is offered after the person leaves, without the case of the step that ran", async () => {
    const leaving = new AbortController();
    const { saved, questions, end } = await ran(
      (held) =>
        Effect.andThen(
          recorded(held),
          Effect.asVoid(
            held.action(
              { title: "Two", does: "Waits.", cases: ["token-renewal-without-an-answer"] },
              Effect.gen(function* () {
                held.note.service("TokenEnds", { answer: "lost" });
                leaving.abort();
                return yield* Effect.never;
              }),
            ),
          ),
        ),
      ["OK", "OK", "SAVE"],
      true,
      leaving.signal,
    );
    expect(saved.map((text) => Object.keys(JSON.parse(text).cases))).toEqual([[ended]]);
    expect([questions.length, Option.getOrUndefined(Exit.findErrorOption(end))]).toEqual([3, new Stopped({ why: "left" })]);
  });

  test("leaves out a dropped case", async () => {
    const { saved } = await ran((held) => Effect.andThen(recorded(held), Effect.sync(() => held.drop([ended]))), ["OK", "SAVE"]);
    expect(saved).toEqual([]);
  });

  test("is not offered without a terminal, and nothing starts", async () => {
    const { told, questions, end } = await ran(recorded, ["OK", "SAVE"], false);
    expect([told, questions, Option.getOrUndefined(Exit.findErrorOption(end))]).toEqual([[], [], new Stopped({ why: "no_terminal" })]);
  });
});

describe("a warning", () => {
  const outside = () => {
    const seen = { fetched: 0, aborted: 0, opened: 0, closed: 0 };
    const network = {
      fetch: (_: unknown, init?: RequestInit) => {
        seen.fetched += 1;
        if (init?.signal?.aborted === true) return Promise.reject(new Error("aborted"));
        return new Promise<Response>((_, fails) => void init?.signal?.addEventListener("abort", () => ((seen.aborted += 1), fails(new Error("aborted")))));
      },
      webSocket: () => {
        seen.opened += 1;
        return Object.assign(new EventTarget(), { close: () => void (seen.closed += 1) }) as unknown as WebSocket;
      },
    };
    return { seen, network };
  };

  test("closes the network, asks no further step and still offers the recording", async () => {
    const { seen, network } = outside();
    const { promise: guarded, resolve } = Promise.withResolvers<typeof network>();
    const { told, questions, saved, end } = await ran(
      ({ action, note, gate }) =>
        Effect.gen(function* () {
          const { fetch, webSocket } = gate.guarded(network);
          resolve({ fetch, webSocket } as typeof network);
          yield* action({ title: "One", does: "Ends.", cases: [ended] }, Effect.sync(() => (note.service("SessionEnded", { code: "NOT_AUTHORIZED_DEVICE" }), note.event(signedOut), [{}, undefined] as const)));
          yield* action(
            { title: "Two", does: "Is warned.", cases: ["token-renewal-without-an-answer"] },
            Effect.gen(function* () {
              note.service("TokenEnds", { answer: "lost" });
              webSocket("wss://one.example");
              const asked = Promise.allSettled([fetch("https://one.example", { signal: new AbortController().signal }), fetch(new Request("https://one.example"))]);
              gate.warns("one");
              gate.warns("two");
              yield* Effect.promise(() => asked);
              return [{}, undefined] as const;
            }),
          );
          yield* action({ title: "Three", does: "Is never offered." }, Effect.succeed([{}, undefined] as const));
        }),
      ["OK", "OK", "SAVE"],
    );
    const { fetch, webSocket } = await guarded;
    await expect(fetch("https://one.example")).rejects.toThrow(TypeError);
    expect(() => webSocket()).toThrow(TypeError);
    expect([seen, Option.getOrUndefined(Exit.findErrorOption(end))]).toEqual([{ fetched: 2, aborted: 2, opened: 1, closed: 1 }, new Stopped({ why: "warned" })]);
    expect(told.filter((line) => line.includes("warning"))).toEqual(["  A warning: one. The network of this run is closed, and nothing more goes out."]);
    expect([questions.length, told.join("\n").includes("Three"), saved.map((text) => Object.keys(JSON.parse(text).cases))]).toEqual([3, false, [[ended]]]);
  });

  test("is not needed for a request that its caller ends", async () => {
    const { seen, network } = outside();
    let isClosed = true;
    await ran(
      ({ gate }) =>
        Effect.promise(async () => {
          const { fetch } = gate.guarded(network as never);
          const callers = [new AbortController(), new AbortController()] as const;
          const asked = Promise.allSettled([fetch("https://one.example", { signal: callers[0].signal }), fetch(new Request("https://one.example", { signal: callers[1].signal }))]);
          for (const caller of callers) caller.abort();
          await Promise.race([asked, Bun.sleep(1_000)]);
          isClosed = gate.isClosed();
        }),
      [],
    );
    expect([seen, isClosed]).toMatchObject([{ fetched: 2, aborted: 2 }, false]);
  });

  test("ends the run while it waits for an answer, and a later answer starts nothing", async () => {
    const { count, acted } = counted();
    let warns = () => {};
    const { end } = await ran(
      (held) => {
        warns = () => held.gate.warns("one");
        return Effect.asVoid(acted(held));
      },
      ["OK"],
      true,
      undefined,
      () => warns(),
    );
    expect([count.runs, Option.getOrUndefined(Exit.findErrorOption(end))]).toEqual([0, new Stopped({ why: "warned" })]);
  });

  test("that a step expects closes the network without a word, and the step goes on", async () => {
    const { seen, network } = outside();
    const { told, end } = await ran(
      ({ gate, sees }) =>
        Effect.gen(function* () {
          const { webSocket } = gate.guarded(network);
          webSocket("wss://one.example");
          gate.expects((sign) => sign === "removed");
          gate.warns("removed");
          gate.warns("other");
          expect(yield* sees("Is it gone?")).toBe(true);
          expect(gate.isClosed()).toBe(true);
        }),
      ["yes"],
    );
    expect([seen.closed, told.some((line) => line.includes("warning")), Exit.isSuccess(end)]).toEqual([1, false, true]);
  });
});

test("two paced steps have the pause between the end of one and the start of the next", async () => {
  const told: Array<string> = [];
  const starts = await Effect.runPromise(
    Effect.gen(function* () {
      const seen: Array<number> = [];
      const paced = openPace("30 seconds", (line) => Effect.sync(() => void told.push(line)));
      const at = Effect.map(DateTime.now, (now) => void seen.push(now.epochMilliseconds));
      const all = yield* Effect.forkChild(Effect.gen(function* () {
        yield* paced(Effect.andThen(at, Effect.sleep("10 seconds")));
        yield* Effect.sleep("5 seconds");
        yield* Effect.exit(paced(Effect.andThen(at, Effect.fail("lost"))));
        yield* paced(at);
        yield* Effect.sleep("31 seconds");
        yield* paced(at);
      }), { startImmediately: true });
      yield* TestClock.adjust("2 minutes");
      yield* Fiber.join(all);
      return seen;
    }).pipe(Effect.provide(TestClock.layer())),
  );
  expect(starts).toEqual([0, 40_000, 70_000, 101_000]);
  expect(told).toEqual(["  Waits 25 seconds first, as a person would.", "  Waits 30 seconds first, as a person would."]);
});

describe("files", () => {
  const folders: Array<string> = [];
  const folder = () => {
    const made = mkdtempSync(path.join(realpathSync(tmpdir()), "live-test-"));
    folders.push(made);
    return made;
  };
  afterAll(() => {
    for (const made of folders) rmSync(made, { recursive: true });
  });

  test("a recording takes the next free name, and never replaces a file", () => {
    const place = path.join(folder(), "recordings");
    recordingIn(place, "line").save("one");
    const next = recordingIn(place, "line");
    writeFileSync(path.join(place, "line-2.json"), "from elsewhere");
    expect(() => next.save("two")).toThrow();
    recordingIn(place, "line").save("three");
    expect(readdirSync(place).toSorted().map((name) => [name, readFileSync(path.join(place, name), "utf8")])).toEqual([["line-1.json", "one"], ["line-2.json", "from elsewhere"], ["line-3.json", "three"]]);
  });

  test.each([["a checkout", (made: string) => mkdirSync(path.join(made, ".git"))], ["a worktree", (made: string) => writeFileSync(path.join(made, ".git"), "gitdir: elsewhere")]])("no folder is made inside %s", async (_, prepares) => {
    const made = folder();
    const inner = path.join(made, "a", "b");
    mkdirSync(inner, { recursive: true });
    prepares(made);
    expect(await Effect.runPromise(Effect.flip(Effect.scoped(temporaryFolder(inner))))).toEqual(new Stopped({ why: "git_checkout" }));
    expect([isInCheckout(inner), isInCheckout(folder()), readdirSync(inner)]).toEqual([true, false, []]);
  });

  test("the folder is for its owner alone, and goes with the run", async () => {
    const made = folder();
    const seen = await Effect.runPromise(Effect.scoped(Effect.map(temporaryFolder(made), (given) => {
      writeFileSync(path.join(given, "sealed"), "x");
      return [given, existsSync(given)] as const;
    })));
    expect([seen[1], path.dirname(seen[0]), readdirSync(made)]).toEqual([true, made, []]);
  });
});

test("the session of a run reads and writes its rows, and refuses a key that was not read", async () => {
  const rows = new Map([["a/1", Buffer.from("one")], ["b/1", Buffer.from("two")]]);
  const store = sessionInMemory(rows);
  const given = Buffer.from("three");
  await Effect.runPromise(store.transact(["a/1", "a/2"], (held) => ({ set: new Map([["a/2", given]]), remove: [...held.keys()], result: undefined })));
  given.fill(0);
  expect([await Effect.runPromise(store.keys("a/")), Buffer.from(Option.getOrThrow(await Effect.runPromise(store.get("a/2")))).toString()]).toEqual([["a/2"], "three"]);
  const refused = await Effect.runPromise(Effect.flip(store.transact([], () => ({ remove: ["b/1"], result: undefined }))));
  expect([refused._tag, rows.has("b/1")]).toEqual(["KeyUnread", true]);
});

test("the network takes the declared addresses alone, and follows no redirect", async () => {
  const sent: Array<unknown> = [];
  const requests = [{ purpose: "messages", method: "POST", destination: "https://api.example.com" }, { purpose: "files", method: "GET", destination: "https://*.cdn.example.com" }, { purpose: "socket", method: "GET", destination: "wss://socket.example.com" }] as const;
  const { fetch, webSocket } = declaredNetwork({ requests }, {
    fetch: async (input, init) => {
      sent.push([(input as Request).method, (input as Request).url, init]);
      return new Response();
    },
    webSocket: (address) => {
      sent.push(address);
      return undefined as never;
    },
  });
  await fetch("https://api.example.com/a", { method: "POST", redirect: "follow", proxy: "http://elsewhere.example" } as RequestInit);
  await fetch(new URL("https://one.cdn.example.com/b"));
  webSocket("wss://socket.example.com/c");
  expect(sent.splice(0)).toEqual([["POST", "https://api.example.com/a", { redirect: "manual" }], ["GET", "https://one.cdn.example.com/b", { redirect: "manual" }], "wss://socket.example.com/c"]);
  expect(await fetch(new Request("https://one.cdn.example.com/b"), { method: "POST" }).catch((error: unknown) => error)).toBeInstanceOf(RequestRefused);
  for (const [address, method] of [["https://api.example.com/a", "GET"], ["http://api.example.com/a", "POST"], ["https://api.example.com.evil.example/a", "POST"], ["https://cdn.example.com/b", "GET"]] as const) expect(await fetch(address, { method }).catch((error: unknown) => error)).toBeInstanceOf(RequestRefused);
  expect(() => webSocket("wss://other.example.com")).toThrow(RequestRefused);
  expect(sent).toEqual([]);
});

describe("the codes of a sign-in", () => {
  const display = (qr: string, more: object = {}) => ({ _tag: "Display", place: { device: "other_device", destination: "", action: "", outcome: "" }, code: { qr }, ...more }) as OfferedStep;

  test("end when the next one comes, and each is shown and noted once", async () => {
    const [shown, noted]: [Array<unknown>, Array<unknown>] = [[], []];
    const { offer, shown: count } = shownCodes({ show: (code) => void shown.push(code) }, { step: (step) => void noted.push(step._tag) });
    const causes = await Effect.runPromise(
      Effect.gen(function* () {
        const first = yield* Effect.forkChild(Effect.flip(offer(display("one"))), { startImmediately: true });
        const second = yield* Effect.forkChild(Effect.flip(offer(display("two", { expiresAt: DateTime.makeUnsafe(0) }))), { startImmediately: true });
        const ends = [(yield* Fiber.join(first)).cause, second.pollUnsafe()];
        yield* Fiber.interrupt(second);
        return ends;
      }),
    );
    expect([causes, shown, noted, count]).toEqual([["replaced", undefined], [{ qr: "one" }, { qr: "two" }], ["Display", "Display"], { codes: 2, texts: 0 }]);
  });

  test("end a little after their time, as in the engine", async () => {
    const { offer } = shownCodes({ show: () => {} }, { step: () => {} });
    const ends = await Effect.runPromise(
      Effect.gen(function* () {
        const waiting = yield* Effect.forkChild(Effect.flip(offer(display("one", { expiresAt: DateTime.makeUnsafe(20_000) }))), { startImmediately: true });
        yield* TestClock.adjust("24 seconds");
        const before = waiting.pollUnsafe();
        yield* TestClock.adjust("1 second");
        return [before, (yield* Fiber.join(waiting)).cause];
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(ends).toEqual([undefined, "expired"]);
  });

  test("refuse a step that asks for a secret", async () => {
    const shown: Array<unknown> = [];
    const { offer } = shownCodes({ show: (code) => void shown.push(code) }, { step: () => {} });
    const end = await Effect.runPromise(Effect.flip(offer({ _tag: "Input", place: { device: "this_device", destination: "", action: "", outcome: "" }, fields: [{ name: "a", label: "a", secret: true }] })));
    expect([end.cause, shown]).toEqual(["refused", []]);
  });
});

describe("the events of a run", () => {
  const thread = (id: string) => ({ platform: "line", account: "a", id });
  const message = (chat: string) => ({ _tag: "MessageCreated", message: { id: `m-${chat}`, thread: thread(chat), timestamp: "2027-01-01T00:00:00.000Z", contentState: "normal", author: { id: "p", isSelf: false }, text: mark, mentions: [], attachments: [] } });
  const person = (id: string) => ({ _tag: "PersonUpdated", person: { id, name: mark, isSelf: false } });
  const info = (id: string) => ({ _tag: "ThreadUpdated", info: { thread: thread(id), kind: "channel" } });
  const batch = (...changes: ReadonlyArray<object>) => ({ _tag: "Batch", source: "live", changes });
  const pairs: ReadonlyArray<readonly [string, (id: string) => object]> = [
    ["a message", (id) => batch(message(id))],
    ["a name", (id) => batch(person(id))],
    ["a chat", (id) => batch(info(id))],
    ["a deletion", (id) => batch({ _tag: "MessageDeleted", occurrence: "o", thread: thread(id), messageId: "m" })],
    ["a link", (id) => ({ _tag: "PostLinked", request: "r", posted: { id: "m", thread: thread(id), timestamp: "2027-01-01T00:00:00.000Z" } })],
    ["a receipt", (id) => ({ _tag: "PostUpdated", update: { thread: thread(id), messageId: "m", state: "read" } })],
    ["two ids", (id) => ({ _tag: "AliasFound", alias: { kind: "person", from: id, to: `${id}2`, evidence: "event" } })],
    ["a gap", (id) => ({ _tag: "SyncGap", source: "live", thread: thread(id), changeKinds: ["MessageCreated"] })],
  ];

  test.each(pairs)("keep %s of the named chats alone", (_, of) => {
    const isOurs = (id: string) => id === "ours";
    expect([ofOurs(eventOf(of("ours")), isOurs), ofOurs(eventOf(of("other")), isOurs)]).toEqual([eventOf(of("ours")), undefined]);
  });

  test("keep the named part of a batch, and what belongs to the whole account", () => {
    const isOurs = (id: string) => id === "ours";
    expect(ofOurs(eventOf(batch(message("other"), message("ours"))), isOurs)).toEqual(eventOf(batch(message("ours"))));
    for (const event of [signedOut, eventOf({ _tag: "HistoryDone", more: "unknown" }), eventOf({ _tag: "SyncGap", source: "live", changeKinds: ["MessageCreated"] })]) expect(ofOurs(event, isOurs)).toEqual(event);
  });

  test("reach the recorder and the log filtered, and the answers reach the recorder", async () => {
    const [noted, pushed, answers]: [Array<unknown>, Array<unknown>, Array<unknown>] = [[], [], []];
    const answer = { _tag: "Unknown", request: "r" };
    const connection = { events: Stream.make(eventOf(batch(message("other"), message("ours"))), eventOf(batch(message("other")))), post: () => Effect.succeed(answer) } as unknown as Connection;
    const held = notedConnection(connection, { event: (event) => void noted.push(event), answer: (given) => void answers.push(given) }, { isOurs: (id) => id === "ours", push: (event) => void pushed.push(event), tell: () => {}, warns: () => {} });
    const all = await Effect.runPromise(Stream.runCollect(held.events));
    await Effect.runPromise((held.post as unknown as (request: object) => Effect.Effect<unknown>)({}));
    expect([all.length, noted, pushed, answers, held.history]).toEqual([2, [eventOf(batch(message("ours")))], [eventOf(batch(message("ours")))], [answer], undefined]);
  });

  test("name on the terminal each state that ends the connection, and warn", async () => {
    const [told, signs]: [Array<string>, Array<string>] = [[], []];
    const states = ["ready", "disconnected", "signed_out", "rate_limited"];
    const connection = { events: Stream.fromIterable(states.map((state) => eventOf({ _tag: "Health", state, symptom: mark }))) } as unknown as Connection;
    const { events } = notedConnection(connection, { event: () => {}, answer: () => {} }, { isOurs: () => true, push: () => {}, tell: (line) => void told.push(line), warns: (sign) => void signs.push(sign) });
    await Effect.runPromise(Stream.runDrain(events));
    expect([told, signs]).toEqual([["  The connection says: signed_out.", "  The connection says: rate_limited."], ["signed_out", "rate_limited"]]);
  });

  test("are found from a mark on, until enough came or the time is over", async () => {
    const log = openLog<number>();
    log.push(1);
    const since = log.mark();
    const odd = (item: number) => (item % 2 === 1 ? item : undefined);
    const both = Effect.runPromise(Effect.all([log.found(odd, { since, count: 2, within: "5 seconds" }), log.found(odd, { since, within: "5 seconds" })], { concurrency: 2 }));
    await Bun.sleep(1);
    for (const item of [2, 3, 5]) log.push(item);
    expect(await both).toEqual([[3, 5], [3]]);
    expect(await Effect.runPromise(log.found(odd, { since: log.mark(), within: "1 millis" }))).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")("the program", () => {
  const started = async (kind: string, typed: ReadonlyArray<string>, env: Record<string, string> = {}, types: Readonly<Record<string, (child: { readonly write: (text: string) => void; readonly kill: (signal: NodeJS.Signals) => void }) => void>> = {}) => {
    const parts: Array<string> = [];
    const decoder = new TextDecoder();
    const left = [...typed];
    const waiting = new Map(Object.entries(types));
    let asked = 0;
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "live-program.ts"), kind], {
      env: { ...process.env, ...env },
      terminal: {
        cols: 100,
        rows: 30,
        data: (terminal, data) => {
          parts.push(decoder.decode(data, { stream: true }));
          for (const [line, act] of waiting) {
            if (!parts.join("").includes(line)) continue;
            waiting.delete(line);
            act({ write: (text) => void terminal.write(text), kill: (signal) => child.kill(signal) });
          }
          const questions = parts.join("").split("> ").length - 1;
          for (; asked < questions; asked += 1) terminal.write(left.shift() ?? "\u0004");
        },
      },
    });
    const code = await child.exited;
    const text = parts.join("");
    return { code, text, runs: [...text.matchAll(/RUNS (\w+)/gu)].map(([, name]) => name) };
  };

  test("starts one action for one OK, even if two are pasted at once", async () => {
    const { code, text, runs } = await started("", ["OK\rOK\r"]);
    expect([code, runs, text.includes("The terminal closed.")]).toEqual([1, ["one"], true]);
  });

  test("takes an OK that is typed while an action runs for no later one", async () => {
    const ends = await Promise.all([started("", ["OK\rO", "\r"]), started("", ["OK\rOK", "\r"])]);
    expect(ends.map(({ runs }) => runs)).toEqual([["one"], ["one"]]);
  });

  test("takes an OK that is typed while the library blocks for no later one", async () => {
    const { runs } = await started("a stall", ["OK\r", "\r"], {}, { STALLS: ({ write }) => void setTimeout(() => write("OK\r"), 150) });
    expect(runs).toEqual(["one"]);
  });

  test("names once what stays, after each kind of end", async () => {
    const ends = await Promise.all([
      started("", ["OK\r", "OK\r"]),
      started("", ["OK\r"]),
      started("a crash", ["OK\r"]),
      started("", ["OK\r"], {}, { "RUNS one": ({ kill }) => kill("SIGTERM") }),
    ]);
    expect(ends.map(({ code, text }) => [code, text.split("STAYS").length - 1])).toEqual([[0, 1], [1, 1], [1, 1], [1, 1]]);
  });

  test("ends the steps after Ctrl+C, and still asks about the recording", async () => {
    const ends = await Promise.all([
      started("a case", ["OK\r", "\r", "OK\r", "SAVE\r"], {}, { "RUNS two": ({ write }) => write("\u0003") }),
      started("a case", ["OK\r", "\u0003", "SAVE\r"]),
      started("a case", ["OK\r", "\r", "SAVE\r"], {}, { "\ntwo": ({ write }) => write("\u0003") }),
      started("a case", ["OK\r", "\r", "\r", "\u0003"], {}, { "without the recording.": ({ write }) => write("SAVE\r") }),
      started("a case", ["OK\r", "\u0003", "\u0003"]),
    ]);
    expect(ends.map(({ code, runs, text }) => [code, runs, text.includes("SAVED A FILE"), text.split("STAYS").length - 1, text.includes("The run ended before its last step.")])).toEqual([
      [1, ["one", "two"], true, 1, true],
      [1, ["one"], true, 1, true],
      [1, ["one"], true, 1, true],
      [0, ["one"], true, 1, false],
      [1, ["one"], false, 1, true],
    ]);
  });

  test.each(["SIGINT", "SIGTERM"] as const)("ends at once after a second %s, names what stays and leaves no folder", async (signal) => {
    const folder = mkdtempSync(path.join(tmpdir(), "live-end-"));
    const { code, text } = await started("a slow end", ["OK\r"], { TMPDIR: folder }, {
      "RUNS one": ({ write, kill }) => (signal === "SIGINT" ? write("\u0003") : kill(signal)),
      CLOSES: ({ kill }) => kill(signal),
    });
    const left = readdirSync(folder);
    rmSync(folder, { recursive: true });
    expect([code, text.split("STAYS").length - 1, left]).toEqual([1, 1, []]);
  });

  test("keeps what the library prints to itself, and goes on after a rejection of it", async () => {
    const quiet = await started("a code", ["OK\r", "OK\r"]);
    expect([quiet.code, quiet.runs, quiet.text.includes("marked line"), quiet.text.includes("\u001b[97;40m[drawn]\u001b[0m")]).toEqual([0, ["one", "two"], false, true]);
    const rejected = await started("a rejection", ["OK\r", "OK\r"]);
    expect([rejected.code, rejected.runs, rejected.text.includes("marked line"), rejected.text.includes("failed in the background")]).toEqual([0, ["one", "two"], false, true]);
  });

  test("ends with a fixed line when the library breaks it", async () => {
    const { code, text, runs } = await started("a crash", ["OK\r"]);
    expect([code, runs, text.includes("marked line"), text.includes("The program failed.")]).toEqual([1, ["one"], false, true]);
  });

  test.each([["a file", {}, "takes no file"], ["", { BUN_CONFIG_VERBOSE_FETCH: "true" }, "prints each request"]])("starts nothing with %p and %p", async (kind, env, why) => {
    const { code, text, runs } = await started(kind, ["OK\r"], env);
    expect([code, runs, text.includes(why), text.includes("Type OK")]).toEqual([1, [], true, false]);
  });
});

test("the program starts nothing without a terminal", () => {
  const { exitCode, stdout, stderr } = Bun.spawnSync([process.execPath, path.join(import.meta.dir, "live-program.ts"), ""], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  expect([exitCode, stdout.toString(), stderr.toString()]).toEqual([1, "", "This program needs a person at a terminal.\n"]);
});
