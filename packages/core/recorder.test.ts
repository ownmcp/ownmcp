import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { type SessionReply, SessionExecutor, type SessionRequest } from "./executor.ts";
import { Admitted, type Journal } from "./journal.ts";
import { makeHarness, recording, replaying, Unrecorded, unobserved } from "./recorder.ts";
import { budgetOf, runAt, withJournal, writeOf } from "./test/journal-store.ts";
import { makeOrigin, ok } from "./test/origin.ts";
import { writeCall } from "./test/stand-in.ts";

const scratch = async <A>(use: (file: string) => Promise<A>) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ownmcp-recorder-test-"));
  try {
    return await use(path.join(directory, "dispatch.sqlite"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const send = (recipient: string): SessionRequest => ({ account: "account-a", operation: "message.send", method: "POST", url: `/send/${recipient}`, body: "hello" });

const recorded = (journal: Journal, answer: Parameters<typeof makeOrigin>[0]) =>
  Effect.gen(function* () {
    const origin = makeOrigin(answer);
    const recorder = yield* recording(origin.executor, journal.stateOf);
    return { origin, recorder };
  });

const inJournal = <A, E>(use: (journal: Journal) => Effect.Effect<A, E>) => scratch((file) => runAt(withJournal(file, use, { generation: "fresh" })));

describe("journal seam", () => {
  test("every write reaches the executor with its marker already durable", async () => {
    const markers = await inJournal((journal) =>
      Effect.gen(function* () {
        const { recorder } = yield* recorded(journal, () => ok("{}"));
        yield* Effect.forEach(["r1", "r2", "r3"], (recipient) => writeCall(journal, budgetOf(), writeOf({ identity: recipient }), send(recipient))).pipe(Effect.provideService(SessionExecutor, recorder.executor));
        return (yield* recorder.entries).map(({ effect, marker }) => [effect, marker]);
      }),
    );
    expect(markers).toEqual([
      ["write", "dispatched"],
      ["write", "dispatched"],
      ["write", "dispatched"],
    ]);
  });

  test("a replayed reply and a replayed absence: the absence is unobserved, and only the independent expectation catches a faulty mapper", async () => {
    const entries = await inJournal((journal) =>
      Effect.gen(function* () {
        const { recorder } = yield* recorded(journal, ({ request }) => (request.url.endsWith("/lost") ? "lost" : ok(JSON.stringify({ recipient: "refused" }))));
        yield* writeCall(journal, budgetOf(), writeOf({ identity: "refused" }), send("refused")).pipe(Effect.provideService(SessionExecutor, recorder.executor));
        yield* writeCall(journal, budgetOf(), writeOf({ identity: "lost" }), send("lost")).pipe(Effect.provideService(SessionExecutor, recorder.executor));
        return yield* recorder.entries;
      }),
    );
    expect(entries.map(unobserved)).toEqual([false, true]);
    const mappers = {
      faithful: (reply: SessionReply) => (reply.body.includes('"refused"') ? "refused" : "submitted"),
      faulty: () => "submitted",
    };
    const replayed = await Effect.runPromise(
      Effect.forEach(Object.entries(mappers), ([name, mapper]) =>
        Effect.gen(function* () {
          const executor = yield* replaying(entries);
          const first = entries[0];
          const generated = first !== undefined && first.observed._tag === "Reply" ? mapper(first.observed.reply) : "absent";
          const result = mapper(yield* executor.write(send("refused")));
          const absent = yield* Effect.flip(executor.write(send("lost")));
          return { name, generatedAgrees: generated === result, callerExpectation: result === "refused", absent: absent._tag };
        }).pipe(Effect.provideService(Admitted, { claim: "replay", account: "account-a" })),
      ),
    );
    expect(replayed).toEqual([
      { name: "faithful", generatedAgrees: true, callerExpectation: true, absent: "ReplyLost" },
      { name: "faulty", generatedAgrees: true, callerExpectation: false, absent: "ReplyLost" },
    ]);
  });

  test("replay serves recorded requests in order and refuses a differing request without consuming its entry", async () => {
    const entries = await inJournal((journal) =>
      Effect.gen(function* () {
        const { recorder } = yield* recorded(journal, ({ request }) => (request.url.endsWith("/lost") ? "lost" : ok(JSON.stringify({ recipient: "refused" }))));
        yield* Effect.forEach(["refused", "lost"], (recipient) => writeCall(journal, budgetOf(), writeOf({ identity: recipient }), send(recipient))).pipe(Effect.provideService(SessionExecutor, recorder.executor));
        return yield* recorder.entries;
      }),
    );
    const expected = send("refused");
    const differing: ReadonlyArray<readonly [string, "read" | "write", SessionRequest]> = [
      ["later entry", "write", send("lost")],
      ["effect", "read", expected],
      ["account", "write", { ...expected, account: "account-b" }],
      ["operation", "write", { ...expected, operation: "post.create" }],
      ["method", "write", { ...expected, method: "PUT" }],
      ["url", "write", { ...expected, url: "/send/other" }],
      ["body", "write", { ...expected, body: "bye" }],
    ];
    const observed = await Effect.runPromise(
      Effect.gen(function* () {
        const executor = yield* replaying(entries);
        const outcome = (effect: "read" | "write", request: SessionRequest) =>
          executor[effect](request).pipe(
            Effect.map((reply) => reply.body),
            Effect.catch((failure) => Effect.succeed(failure._tag)),
            Effect.catchDefect((defect) => Effect.succeed(defect instanceof Unrecorded ? "Unrecorded" : String(defect))),
          );
        const refused = yield* Effect.forEach(differing, ([field, effect, request]) => Effect.map(outcome(effect, request), (result) => [field, result]));
        return { refused, first: yield* outcome("write", expected), second: yield* outcome("write", send("lost")), after: yield* outcome("write", expected) };
      }).pipe(Effect.provideService(Admitted, { claim: "replay", account: "account-a" })),
    );
    expect(observed).toEqual({
      refused: differing.map(([field]) => [field, "Unrecorded"]),
      first: JSON.stringify({ recipient: "refused" }),
      second: "ReplyLost",
      after: "Unrecorded",
    });
  });

  test("the shared harness fails its final step naming the dispatch or journal record that no step named", async () => {
    const outcomes = await inJournal((journal) =>
      Effect.gen(function* () {
        const { recorder } = yield* recorded(journal, () => ok("{}"));
        const harness = yield* makeHarness([
          Effect.map(recorder.entries, (entries) => entries.map(({ request }) => ({ kind: "dispatch" as const, name: request.operation }))),
          Effect.map(journal.claims, (claims) => claims.map(({ operation }) => ({ kind: "journal" as const, name: operation }))),
        ]);
        const finish = Effect.match(harness.finish, { onSuccess: () => "passed", onFailure: (error) => (error._tag === "Unnamed" ? error.record : error._tag) });
        const call = (identity: string) => writeCall(journal, budgetOf(), writeOf({ identity }), send(identity)).pipe(Effect.provideService(SessionExecutor, recorder.executor));
        yield* harness.step({ kind: "dispatch", name: "message.send" });
        yield* harness.step({ kind: "journal", name: "message.send" });
        yield* call("one");
        const named = yield* finish;
        yield* call("two");
        const extraDispatch = yield* finish;
        yield* harness.step({ kind: "dispatch", name: "message.send" });
        yield* harness.step({ kind: "journal", name: "message.send" });
        yield* journal.admit(budgetOf(), writeOf({ identity: "three" }));
        const extraRecord = yield* finish;
        return { named, extraDispatch, extraRecord };
      }),
    );
    expect(outcomes.named).toBe("passed");
    expect(outcomes.extraDispatch).toBe("dispatch message.send");
    expect(outcomes.extraRecord).toBe("journal message.send");
  });
});
