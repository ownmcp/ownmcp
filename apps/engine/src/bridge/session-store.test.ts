import { describe, expect, test } from "bun:test";
import path from "node:path";
import { SiteAddress } from "@ownmcp.dev/bridge-sdk/capabilities";
import { Duration, Effect, Exit, Schema } from "effect";
import { endsBefore, scratch } from "../../test/bridge/folder.ts";
import { pooled } from "../../test/bridge/pooled.ts";
import { carrierWith, childProgram, keysOf, type Saved, savedAt, type SavedOptions, threeFormats, twoFormats } from "../../test/bridge/saved.ts";
import { isAlive, settled } from "../../test/bridge/worker.ts";
import { fileFence } from "../fence-file.ts";
import { limits } from "./limits.ts";
import type { PoolOptions } from "./pool.ts";
import type { BridgeCalls } from "./remote.ts";
import { memoryKeeper, type SessionKeeper } from "./session.ts";
import type { SavedSession } from "./session-store.ts";

const mebi = 1024 * 1024;

const savedIn = async (root: string, options: SavedOptions = {}) => {
  const saved = await savedAt(root, options);
  endsBefore(root, saved.close);
  return saved;
};

const poolOn = (saved: Saved, options: Partial<PoolOptions> = {}, session: Partial<Pick<SavedSession, "site" | "formats">> = {}) =>
  pooled(options, (plan) => ({ ...plan, keeper: saved.keeperOf(path.basename(plan.folders.directory), session) }));

const read = (name: string, input: Schema.Json = 1) => ({ operations }: BridgeCalls) => {
  const own = operations?.[name];
  return own?.effect === "read" ? own.run(input) : Effect.die(new Error(`no read ${name}`));
};

const outcomeOf = <A, E extends { readonly _tag: string }>(call: Effect.Effect<A, E>) => Effect.runPromise(Effect.match(call, { onSuccess: () => "answered", onFailure: ({ _tag }) => _tag }));

const healthOf = async ({ pool }: Awaited<ReturnType<typeof pooled>>, account = "a") => {
  const { state, symptom } = await Effect.runPromise(pool.health(account));
  return { state, symptom };
};

const openedBy = (saved: Saved, keeper: SessionKeeper) => saved.run(Effect.scoped(Effect.match(keeper.opened, { onSuccess: (steps) => steps, onFailure: ({ health }) => health })));

const saving = (saved: Saved, keeper: SessionKeeper, set: Readonly<Record<string, string>>, remove: ReadonlyArray<string> = [], isCurrent = () => true) => saved.run(Effect.exit(keeper.save({ set: keysOf(set), remove }, isCurrent)));

const endOf = async (root: string, step: "save" | "replace", moment: "before" | "after") => {
  const child = Bun.spawn([process.execPath, "--no-install", childProgram, root, step, moment], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [output, errors] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
  return { output, errors };
};

const killed = { output: "", errors: "" };

describe("the saved session of an account", () => {
  test("is there after a disconnect and a new start of the engine", async () => {
    const root = scratch("session-kept");
    const first = await savedIn(root);
    const before = await poolOn(first);
    await Effect.runPromise(before.use("a", read("add", { key: "k", add: "one" })));
    await Effect.runPromise(before.pool.retire("a"));
    await first.run(first.handles.retire("a", "Disconnected"));
    await before.close();
    await first.close();
    const next = await savedIn(root);
    await next.run(next.handles.connect("a"));
    const after = await poolOn(next);
    await Effect.runPromise(after.use("a", read("add", { key: "k", add: " two" })));
    expect(await next.sessionOf("a")).toEqual({ format: 2, site: "", keys: { k: "one two" } });
  }, 60_000);

  test("takes two changes of one value one after the other", async () => {
    const saved = await savedIn(scratch("session-two"));
    const { use } = await poolOn(saved);
    await Effect.runPromise(Effect.all([use("a", read("add", { key: "k", add: "a" })), use("a", read("add", { key: "k", add: "b" }))], { concurrency: "unbounded" }));
    expect(String((await saved.sessionOf("a")).keys["k"]).split("").toSorted()).toEqual(["a", "b"]);
  }, 60_000);

  test("takes a change of 3 MiB whole", async () => {
    const saved = await savedIn(scratch("session-large"));
    const { use } = await poolOn(saved);
    const answer = await outcomeOf(use("a", read("add", { key: "k", add: "a", size: 3 * mebi })));
    expect({ answer, session: await saved.sessionOf("a") }).toEqual({ answer: "answered", session: { format: 2, site: "", keys: { k: 3 * mebi } } });
  }, 60_000);

  test("refuses a change above its limit, and keeps the old value", async () => {
    const saved = await savedIn(scratch("session-limit"));
    await saved.plant("a", { format: 2, keys: { k: "old", large: 40 * mebi } });
    const keeper = saved.keeperOf("a");
    const change = { set: new Map([["k", new TextEncoder().encode("new")], ["more", new Uint8Array(30 * mebi)]]), remove: [] };
    const refused = await saved.run(Effect.exit(keeper.save(change, () => true)));
    expect({ isRefused: Exit.isFailure(refused), session: await saved.sessionOf("a") }).toEqual({ isRefused: true, session: { format: 2, site: "", keys: { k: "old", large: 40 * mebi } } });
  }, 60_000);

  test("saves its format with its first key", async () => {
    const saved = await savedIn(scratch("session-first"));
    const keeper = saved.keeperOf("a");
    const steps = await openedBy(saved, keeper);
    await saving(saved, keeper, { k: "one" });
    expect({ steps, session: await saved.sessionOf("a"), next: await openedBy(saved, keeper) }).toEqual({ steps: [], session: { format: 2, site: "", keys: { k: "one" } }, next: [] });
  });

  test("takes no change of a retired worker", async () => {
    const saved = await savedIn(scratch("session-retired"));
    await saved.plant("a", { format: 2, keys: { k: "old" } });
    const keeper = saved.keeperOf("a");
    const tagOf = (work: ReturnType<SessionKeeper["save"]>) => saved.run(Effect.match(work, { onSuccess: () => "saved", onFailure: ({ _tag }) => _tag }));
    const answers = [await tagOf(keeper.save({ set: keysOf({ k: "new" }), remove: [] }, () => false)), await tagOf(keeper.replace([{ from: 2, to: 1 }], keysOf({ k: "new" }), () => false))];
    expect({ answers, session: await saved.sessionOf("a") }).toEqual({ answers: ["WriterRetired", "WriterRetired"], session: { format: 2, site: "", keys: { k: "old" } } });
  });

  test("is written after its key store was locked during the run", async () => {
    const saved = await savedIn(scratch("session-lock-later"), { isClockHeld: true });
    const keeper = saved.keeperOf("a");
    await saved.run(
      Effect.scoped(
        Effect.gen(function* () {
          yield* keeper.opened;
          saved.lock();
          yield* Effect.promise(() => saved.pass("61 seconds"));
          yield* keeper.save({ set: keysOf({ k: "later" }), remove: [] }, () => true);
        }),
      ),
    );
    saved.lock(false);
    expect((await saved.sessionOf("a")).keys).toEqual({ k: "later" });
  });

  test("behind a locked key store starts no process, and starts with the next call after that", async () => {
    const saved = await savedIn(scratch("session-lock-before"));
    saved.lock();
    const pool = await poolOn(saved);
    for (let count = 1; count <= 7; count += 1) await outcomeOf(pool.use("a", read("echo")));
    const during = { health: await healthOf(pool), pids: pool.pids() };
    saved.lock(false);
    expect({ during, after: await outcomeOf(pool.use("a", read("echo"))) }).toEqual({ during: { health: { state: "locked", symptom: undefined }, pids: [] }, after: "answered" });
  }, 60_000);

  test("on a full disk ends the worker, and keeps the old value", async () => {
    let isFull = false;
    const carrier = carrierWith((text, run) => {
      if (isFull && text === "COMMIT") throw Object.assign(new Error("database or disk is full"), { code: 13, extendedCode: 13, errno: 13, operation: "step" });
      return run();
    });
    const saved = await savedIn(scratch("session-full"), { carrier });
    await saved.plant("a", { format: 2, keys: { k: "old" } });
    const { use, logs } = await poolOn(saved, { restartMillis: 60_000 });
    await Effect.runPromise(use("a", read("echo")));
    isFull = true;
    const answer = await outcomeOf(use("a", read("add", { key: "k", add: "new" })));
    const isEnded = await settled(() => logs.some((line) => line.endsWith("ended: session")));
    isFull = false;
    expect({ answer: answer === "answered", isEnded, keys: (await saved.sessionOf("a")).keys }).toEqual({ answer: false, isEnded: true, keys: { k: "old" } });
  }, 60_000);

  const change = { format: 2, site: "", keys: { gone: "old", token: "old" } };

  test("is the old one after a kill before the commit, and the new one after it", async () => {
    const outcomes = await Promise.all(
      (["before", "after"] as const).map(async (moment) => {
        const root = scratch(`session-kill-${moment}`);
        const first = await savedIn(root);
        await first.plant("a", change);
        await first.close();
        const end = await endOf(root, "save", moment);
        return { end, session: await (await savedIn(root)).sessionOf("a") };
      }),
    );
    expect(outcomes).toEqual([
      { end: killed, session: change },
      { end: killed, session: { format: 2, site: "", keys: { other: "new", token: "new" } } },
    ]);
  }, 60_000);
});

describe("the session of one site", () => {
  const siteOf = (address: string): SiteAddress => Schema.decodeUnknownSync(SiteAddress)(address);
  const own = "https://chat.example:8443/team";
  const others = ["https://other.example:8443/team", "https://chat.example/team", "https://chat.example:8443/other"];

  test("is read for no other address and no other account, at the first connection and at a new one", async () => {
    const root = scratch("session-site");
    const accounts = ["a", "b"];
    const first = await savedIn(root, { accounts });
    await saving(first, first.keeperOf("a", { site: siteOf(own) }), { k: "secret" });
    const seenBy = async (saved: Saved, account: string, site: string) => {
      const keeper = saved.keeperOf(account, { site: siteOf(site) });
      return { opened: await openedBy(saved, keeper), names: await saved.run(keeper.names("")), values: (await saved.run(keeper.read(["k"]))).size };
    };
    const seen = async (saved: Saved) => ({ own: await seenBy(saved, "a", own), others: await Promise.all(others.map((site) => seenBy(saved, "a", site))), account: await seenBy(saved, "b", own) });
    const early = await seen(first);
    await first.close();
    const foreign = { opened: { state: "signed_out" as const, symptom: "session_of_another_site" }, names: [], values: 0 };
    const expected = { own: { opened: [], names: ["k"], values: 1 }, others: others.map(() => foreign), account: { opened: [], names: [], values: 0 } };
    const next = await savedIn(root, { accounts });
    expect({ early, later: await seen(next) }).toEqual({ early: expected, later: expected });
  });

  test("takes no change from a keeper of another address", async () => {
    const saved = await savedIn(scratch("session-site-change"));
    await saving(saved, saved.keeperOf("a", { site: siteOf(own) }), { k: "old" });
    await saving(saved, saved.keeperOf("a", { site: siteOf("https://other.example/team") }), { k: "new" });
    expect(await saved.sessionOf("a")).toEqual({ format: 2, site: own, keys: { k: "old" } });
  });
});

describe("a session of another format", () => {
  const started = async (label: string, session: Parameters<Saved["plant"]>[1], formats = twoFormats, options: Partial<PoolOptions> = {}) => {
    const root = scratch(label);
    const saved = await savedIn(root);
    await saved.plant("a", session);
    return { root, saved, pool: await poolOn(saved, options, { formats }) };
  };
  const stepsIn = (notes: ReadonlyArray<string>) => notes.filter((note) => note.startsWith("step"));

  test("is changed over each format between them, once", async () => {
    const outcomes = await Promise.all(
      ([[twoFormats, "session-one-step"], [threeFormats, "session-two-steps"]] as const).map(async ([formats, label]) => {
        const { saved, pool } = await started(label, { format: 1, keys: { session: "first" } }, formats);
        const answer = await outcomeOf(pool.use("a", read("echo")));
        await Effect.runPromise(pool.pool.renew(["a"]));
        const next = await outcomeOf(pool.use("a", read("echo")));
        const { format, keys } = await saved.sessionOf("a");
        return { answers: [answer, next], format, session: keys["session"], steps: stepsIn(pool.notes()) };
      }),
    );
    expect(outcomes).toEqual([
      { answers: ["answered", "answered"], format: 2, session: "first 2", steps: ["step 1 2"] },
      { answers: ["answered", "answered"], format: 3, session: "first 2 3", steps: ["step 1 2", "step 2 3"] },
    ]);
  }, 60_000);

  const unknown = [
    ["that nobody knows", { format: 9, keys: { k: "old" } }, twoFormats, "unknown_session_format: found 9, supported 1, 2"],
    ["without a number", { keys: { k: "old" } }, twoFormats, "unknown_session_format: found none, supported 1, 2"],
    ["of a newer app", { format: 2, keys: { k: "old" } }, { reads: [1], writes: 1, migrations: [] }, "unknown_session_format: found 2, supported 1"],
  ] as const;

  test.each(unknown)("%s starts no process and changes nothing", async (_, session, formats, symptom) => {
    const { saved, pool } = await started("session-unknown", session, formats);
    const answer = await outcomeOf(pool.use("a", read("echo")));
    expect({ answer, health: await healthOf(pool), pids: pool.pids(), session: await saved.sessionOf("a") }).toEqual({ answer: "SessionUnavailable", health: { state: "incompatible", symptom }, pids: [], session: { site: "", ...session } });
  }, 60_000);

  test.each(["throws", "empties", "unreadable"])("whose step %s stays as it was, and starts no more by itself", async (plant) => {
    const session = { format: 1, site: "", keys: { plant, session: "canary-of-a-session" } };
    const { saved, pool } = await started(`session-${plant}`, session);
    const answer = await outcomeOf(pool.use("a", read("echo")));
    await Bun.sleep(300);
    expect({ answer, health: await healthOf(pool), steps: stepsIn(pool.notes()), processes: pool.pids().length, session: await saved.sessionOf("a"), told: pool.logs.filter((line) => line.includes("canary")) }).toEqual({
      answer: "SessionUnavailable",
      health: { state: "incompatible", symptom: "session_format_change_failed" },
      steps: ["step 1 2"],
      processes: 1,
      session,
      told: [],
    });
  }, 60_000);

  test("whose worker is killed in its last step begins again from the old one", async () => {
    const session = { format: 1, site: "", keys: { plant: "kills", session: "first" } };
    const { saved, pool } = await started("session-killed-step", session, threeFormats, { restartMillis: 4_000 });
    await outcomeOf(pool.use("a", read("echo")));
    const between = await saved.sessionOf("a");
    await settled(() => stepsIn(pool.notes()).length === 4, 20_000);
    await settled(() => Effect.runSync(pool.pool.health("a")).state === "ready", 20_000);
    const { format, keys } = await saved.sessionOf("a");
    expect({ between, steps: stepsIn(pool.notes()), format, session: keys["session"] }).toEqual({ between: session, steps: ["step 1 2", "step 2 3", "step 1 2", "step 2 3"], format: 3, session: "first 2 3" });
  }, 60_000);

  test("whose step never ends is stopped at the deadline, and another account answers meanwhile", async () => {
    const session = { format: 1, site: "", keys: { plant: "loops", session: "first" } };
    const root = scratch("session-endless");
    const saved = await savedIn(root, { accounts: ["a", "b"] });
    await saved.plant("a", session);
    const pool = await poolOn(saved, { restartMillis: 60_000, limits: { readyMillis: 12_000 } });
    await Effect.runPromise(pool.use("b", read("echo")));
    let isOver = false;
    const call = outcomeOf(pool.use("a", read("echo"))).finally(() => (isOver = true));
    await settled(() => stepsIn(pool.notes()).length === 1, 12_000);
    const meanwhile = { answer: await Effect.runPromise(pool.use("b", read("echo", 5))), isOver };
    const answer = await call;
    const [, stopped = 0] = pool.pids();
    expect({ meanwhile, answer, isStopped: !isAlive(stopped), isTold: pool.logs.some((line) => line.endsWith("ended: too late")), session: await saved.sessionOf("a") }).toEqual({ meanwhile: { answer: 5, isOver: false }, answer: "SessionUnavailable", isStopped: true, isTold: true, session });
  }, 60_000);

  test("waits for the lock of an older worker, and runs no step before", async () => {
    const session = { format: 1, site: "", keys: { session: "first" } };
    const { saved, pool } = await started("session-lock", session, twoFormats, { restartMillis: 60_000, limits: { lockMillis: 500 } });
    const answer = await Effect.runPromise(
      Effect.scoped(
        Effect.andThen(
          fileFence(path.join(pool.directoryOf("a"), "writer.lock"), Duration.seconds(5)),
          Effect.promise(() => outcomeOf(pool.use("a", read("echo")))),
        ),
      ),
    );
    expect({ answer, isTold: pool.logs.some((line) => line.endsWith("ended: lock held")), steps: stepsIn(pool.notes()), session: await saved.sessionOf("a") }).toEqual({ answer: "SessionUnavailable", isTold: true, steps: [], session });
  }, 60_000);

  test("of 3 MiB is changed whole", async () => {
    const { saved, pool } = await started("session-large-change", { format: 1, keys: { large: 3 * mebi, session: "first" } });
    const answer = await outcomeOf(pool.use("a", read("echo")));
    expect({ answer, session: await saved.sessionOf("a") }).toEqual({ answer: "answered", session: { format: 2, site: "", keys: { large: 3 * mebi, session: "first 2" } } });
  }, 60_000);

  test("is whole on one side of the commit when the engine is killed", async () => {
    const old = { format: 1, site: "", keys: { gone: "old", token: "old" } };
    const outcomes = await Promise.all(
      (["before", "after"] as const).map(async (moment) => {
        const root = scratch(`session-change-kill-${moment}`);
        const first = await savedIn(root);
        await first.plant("a", old);
        await first.close();
        const end = await endOf(root, "replace", moment);
        const next = await savedIn(root);
        return { end, session: await next.sessionOf("a"), steps: await openedBy(next, next.keeperOf("a")) };
      }),
    );
    expect(outcomes).toEqual([
      { end: killed, session: old, steps: [{ from: 1, to: 2 }] },
      { end: killed, session: { format: 2, site: "", keys: { token: "new" } }, steps: [] },
    ]);
  }, 60_000);
});

describe("the session of a sign-in in the memory of the engine", () => {
  test("takes as much as a saved one, and no byte more", async () => {
    const { keeper, held } = memoryKeeper();
    const taken = (size: number) => Effect.runPromise(Effect.map(Effect.exit(keeper.save({ set: new Map([["k", new Uint8Array(size - 1)]]), remove: [] }, () => true)), Exit.isSuccess));
    expect([await taken(limits.sessionBytes), await taken(limits.sessionBytes + 1), held().get("k")?.length]).toEqual([true, false, limits.sessionBytes - 1]);
  });
});
