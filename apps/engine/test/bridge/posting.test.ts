import { describe, expect, test } from "bun:test";
import path from "node:path";
import { messageScope } from "@ownmcp.dev/mirror/intake";
import { Effect, Latch } from "effect";
import type { Intake } from "../../src/bridge/intake-commit.ts";
import { account, news } from "./intake-desk.ts";
import { asksFor, own, request, sends } from "./posting.ts";
import type { ReportingEngine } from "./reporting.ts";
import { postedAs } from "./reporting-bridge.ts";
import { endsOf, placeWith, refusals, refusingOnce } from "./reporting-place.ts";
import { isAlive, linesOf, settled } from "./worker.ts";

const saved = [`own-w1@garden "${own}"`];

const gapOf = `${messageScope("garden")} message`;

const posts = ({ notes }: Pick<Awaited<ReturnType<typeof placeWith>>, "notes">) => notes().filter((note) => note === `post ${request}`).length;

const stateOf = async ({ held, waiting, lost }: ReportingEngine) => ({ held: await held(), waiting: await waiting(), lost: await lost() });

const killedAt = async (root: string, moment: "the text waits" | "the message is saved" | "the answer is open", isReached: () => boolean = () => false) => {
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "posting-child.ts"), root, moment], { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  const errors = child.stderr.text();
  if (moment === "the answer is open") {
    await settled(isReached, 30_000);
    child.kill("SIGKILL");
  }
  const code = await child.exited;
  if (child.signalCode !== "SIGKILL" && !(process.platform === "win32" && code !== 0)) throw new Error(`The engine was not killed: ${await errors}`);
  await settled(() => !linesOf(path.join(root, "starts")).map(Number).some(isAlive));
};

describe("a post that the provider takes", () => {
  test("is in the mirror when its call answers, without a word from the provider", async () => {
    const place = await placeWith();
    const running = await place.engine();
    expect({ outcome: await sends(running), ...(await stateOf(running)), posts: posts(place) }).toEqual({ outcome: "Submitted", held: saved, waiting: [], lost: [], posts: 1 });
  }, 60_000);

  test("without a name leaves one gap after the next start, and a late name still saves it", async () => {
    const place = await placeWith({ posts: "unnamed" });
    const before = await place.during(async (running) => ({ outcome: await sends(running), ...(await stateOf(running)) }));
    const after = await place.during(async (running) => {
      await running.settles();
      const missing = await stateOf(running);
      await running.tell(news({ _tag: "PostLinked", request, posted: { ...postedAs(account.id, request), timestamp: "2026-12-01T10:30:00.000Z" } }));
      await running.settles();
      return { missing, late: await stateOf(running) };
    });
    expect({ before, after, posts: posts(place) }).toEqual({
      before: { outcome: "Submitted", held: [], waiting: ["w1 1"], lost: [] },
      after: { missing: { held: [], waiting: ["w1 2"], lost: [gapOf] }, late: { held: saved, waiting: [], lost: [gapOf] } },
      posts: 1,
    });
  }, 60_000);
});

test("a post that the provider refuses leaves nothing", async () => {
  const running = await (await placeWith({ posts: "refused" })).engine();
  expect({ outcome: await sends(running), ...(await stateOf(running)), columns: await running.columns(own) }).toEqual({ outcome: "Rejected", held: [], waiting: [], lost: [], columns: [] });
}, 60_000);

describe("a post whose answer is lost with its engine", () => {
  const lostWith = async () => {
    const place = await placeWith({ posts: "unanswered" });
    await killedAt(place.root, "the answer is open", () => posts(place) === 1);
    return place;
  };

  test("is in the mirror once a lookup answers, and was sent once", async () => {
    const place = await lostWith();
    const seen = await place.during(async (running) => ({ before: await stateOf(running), found: await asksFor(running), after: await stateOf(running), again: await asksFor(running), end: await stateOf(running) }));
    const after = { held: saved, waiting: [], lost: [] };
    expect({ ...seen, posts: posts(place) }).toEqual({ before: { held: [], waiting: ["w1 0"], lost: [] }, found: "own-w1", after, again: "own-w1", end: after, posts: 1 });
  }, 60_000);

  test("is in the mirror once if the next engine is killed right behind the save", async () => {
    const place = await lostWith();
    await killedAt(place.root, "the message is saved");
    const seen = await place.during(async (running) => ({ before: await stateOf(running), found: await asksFor(running), after: await stateOf(running) }));
    const after = { held: saved, waiting: [], lost: [] };
    expect({ ...seen, posts: posts(place) }).toEqual({ before: after, found: "own-w1", after, posts: 1 });
  }, 60_000);

  test("stays unclear if the lookup finds nothing", async () => {
    const place = await lostWith();
    place.plan({ finds: false });
    const seen = await place.during(async (running) => ({ found: await asksFor(running), ...(await stateOf(running)) }));
    expect({ ...seen, posts: posts(place) }).toEqual({ found: "nothing", held: [], waiting: ["w1 0"], lost: [], posts: 1 });
  }, 60_000);
});

test("a post is never sent if the engine is killed right behind the save of its text", async () => {
  const place = await placeWith();
  await killedAt(place.root, "the text waits");
  const seen = await place.during(async (running) => {
    await running.settles();
    return stateOf(running);
  });
  expect({ ...seen, posts: posts(place) }).toEqual({ held: [], waiting: ["w1 0"], lost: [], posts: 0 });
}, 60_000);

describe("when the disk is full", () => {
  const fullAt = (call: "posts" | "found" | "settles") => {
    const { carrier, arm } = refusingOnce(refusals["the disk is full"]);
    let isFull = false;
    const armed = <A, E>(work: Effect.Effect<A, E>) =>
      Effect.suspend(() => {
        if (isFull) return work;
        isFull = true;
        arm();
        return work;
      });
    const around = (intake: Intake): Intake => ({
      ...intake,
      posts: (...given) => (call === "posts" ? armed(intake.posts(...given)) : intake.posts(...given)),
      found: (...given) => (call === "found" ? armed(intake.found(...given)) : intake.found(...given)),
      settles: (outcome) => (call === "settles" ? armed(intake.settles(outcome)) : intake.settles(outcome)),
    });
    return { carrier, around, restartMillis: 20 };
  };

  const isStartedAnew = (place: Awaited<ReturnType<typeof placeWith>>) => settled(() => place.notes().filter((note) => note.startsWith("goes on")).length === 2);

  test("before the text waits, nothing is sent, and the worker starts anew", async () => {
    const place = await placeWith();
    const running = await place.engine(fullAt("posts"));
    const outcome = await sends(running);
    const isNew = await isStartedAnew(place);
    await running.settles();
    expect({ outcome, isNew, ...(await stateOf(running)), ends: endsOf(running), posts: posts(place) }).toEqual({ outcome: "Rejected", isNew: true, held: [], waiting: [], lost: [], ends: ["ended: intake"], posts: 0 });
  }, 60_000);

  test("under a lookup, no caller gets its answer, and the next one saves the message once", async () => {
    const place = await placeWith({ posts: "unnamed" });
    const running = await place.engine(fullAt("found"));
    await sends(running);
    const first = await asksFor(running);
    const isNew = await isStartedAnew(place);
    await running.settles();
    expect({ first, isNew, second: await asksFor(running), held: await running.held(), waiting: await running.waiting(), ends: endsOf(running), posts: posts(place) }).toEqual({ first: "ChatError", isNew: true, second: "own-w1", held: saved, waiting: [], ends: ["ended: intake"], posts: 1 });
  }, 60_000);

  test("behind the answer, the caller still gets it, and the text waits", async () => {
    const place = await placeWith({ posts: "unnamed" });
    const running = await place.engine(fullAt("settles"));
    const outcome = await sends(running);
    const isNew = await isStartedAnew(place);
    await running.settles();
    expect({ outcome, isNew, ...(await stateOf(running)), ends: endsOf(running), posts: posts(place) }).toEqual({ outcome: "Submitted", isNew: true, held: [], waiting: ["w1 0"], lost: [], ends: ["ended: intake"], posts: 1 });
  }, 60_000);
});

test("nothing is sent for an account that is disconnected while the text of a post goes to the store", async () => {
  const place = await placeWith();
  const reached = Latch.makeUnsafe();
  const open = Latch.makeUnsafe();
  const around = (intake: Intake): Intake => ({ ...intake, posts: (...given) => Effect.sync(() => reached.openUnsafe()).pipe(Effect.andThen(open.await), Effect.andThen(intake.posts(...given))) });
  const running = await place.engine({ around });
  const outcome = sends(running);
  await Effect.runPromise(reached.await);
  const gone = Effect.runPromise(running.pool.retire("account-1"));
  await settled(() => !running.pids().some(isAlive));
  open.openUnsafe();
  await gone;
  expect({ outcome: await outcome, held: await running.held(), waiting: await running.waiting(), posts: posts(place) }).toEqual({ outcome: "Rejected", held: [], waiting: [], posts: 0 });
}, 60_000);

test("the text of a post goes if its worker ends before the post leaves", async () => {
  const place = await placeWith();
  const reached = Latch.makeUnsafe();
  const open = Latch.makeUnsafe();
  const around = (intake: Intake): Intake => ({ ...intake, posts: (...given) => intake.posts(...given).pipe(Effect.andThen(Effect.sync(() => reached.openUnsafe())), Effect.andThen(open.await)) });
  const running = await place.engine({ around });
  const outcome = sends(running);
  await Effect.runPromise(reached.await);
  const before = await running.waiting();
  for (const pid of running.pids()) process.kill(pid, "SIGKILL");
  await settled(() => endsOf(running).length === 1);
  open.openUnsafe();
  expect({ before, outcome: await outcome, held: await running.held(), waiting: await running.waiting(), posts: posts(place) }).toEqual({ before: ["w1 0"], outcome: "Rejected", held: [], waiting: [], posts: 0 });
}, 60_000);

test("the log of an engine has no word of a post, also if the store refuses it", async () => {
  const { carrier, arm } = refusingOnce(refusals["the disk is full"]);
  const around = (intake: Intake): Intake => ({ ...intake, posts: (...given) => Effect.andThen(Effect.sync(arm), intake.posts(...given)) });
  const place = await placeWith();
  const logs = async (options: Parameters<typeof place.during>[1]) =>
    place.during(async (running) => {
      const outcome = await sends(running);
      return { outcome, hasLog: running.logs.length > 0, words: running.logs.filter((line) => line.includes(own)) };
    }, options);
  expect([await logs({ carrier, around }), await logs({})]).toEqual([
    { outcome: "Rejected", hasLog: true, words: [] },
    { outcome: "Submitted", hasLog: true, words: [] },
  ]);
}, 60_000);
