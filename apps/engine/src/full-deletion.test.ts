import { afterEach, describe, expect, test } from "bun:test";
import { symlinkSync } from "node:fs";
import path from "node:path";
import type { DataClass } from "@ownmcp.dev/contracts/account-data";
import { Duration, Effect } from "effect";
import { onDisk } from "../test/full-disk.ts";
import { scratch } from "../test/harness.ts";
import { holding, until } from "../test/registered-accounts.ts";
import { connect, type Engine, engineAt, filledStoresIn, foldersIn, keysIn, recordingKeysIn, recordingsIn, type Seams, signedInAs } from "../test/saved-accounts.ts";
import type { AccountRegistry } from "./accounts.ts";

const closers: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

const retry = Duration.millis(20);

const both = ["browser", "mirror"] as const;

const every = [...both, "capture"] as const;

const isThere = (root: string, account: string) => ({ capture: recordingsIn(root).includes(account) || recordingKeysIn(root).includes(account), browser: foldersIn(root).includes(account), mirror: filledStoresIn(root).includes(account) || keysIn(root).includes(account) });

type There = ReturnType<typeof isThere>;

const stateIn = async (engine: Engine, account: string) => (await engine.known()).find((row) => row.account === account)?.held?._tag;

type Answer = { readonly said: string; readonly erased: ReadonlyArray<string>; readonly done: boolean };

const answerOf = async (engine: Engine, account: string, classes: ReadonlyArray<DataClass>): Promise<Answer> => {
  const answer = await engine.erase(account, classes).catch((error: unknown) => error);
  if (typeof answer !== "object" || answer === null || !("_tag" in answer)) return { said: String(answer), erased: [], done: false };
  if (!("classes" in answer && "state" in answer) || !Array.isArray(answer.classes)) return { said: String("reason" in answer ? answer.reason : answer._tag), erased: [], done: false };
  return { said: `${answer.state} (${answer.classes.map(({ name, result }) => `${name} ${result}`).join(", ")})`, erased: answer.classes.flatMap(({ name, result }) => (result === "erased" ? [name] : [])), done: true };
};

const isTrue = ({ said, erased, done }: Answer, there: There) => (done ? every.every((name) => !erased.includes(name) || !there[name]) : said !== "NotSaved" || (there.browser && there.mirror));

const startedIn = async (root: string, seams: Seams, records = false) => {
  symlinkSync(scratch("full-keys"), path.join(root, "keys"), "junction");
  const engine = await engineAt(root, seams);
  closers.push(engine.close);
  const [account, other] = [await connect(root, engine, "alice"), await connect(root, engine, "bob")];
  if (records) await engine.record({ _tag: "Account", account });
  await engine.disconnect(account);
  return { engine, account, other };
};

const endIn = async (root: string, engine: Engine, account: string, other: string) => {
  const { identities, removals } = await engine.rows();
  return { state: await stateIn(engine, account), there: isThere(root, account), persons: identities.map((row) => row.account), removals: removals.length, pending: await engine.inFence((fence) => fence.pending), other: [await stateIn(engine, other), signedInAs(root, other)] };
};

const endings = ["the retry", "a restart", "a restart on the full disk", "the same call"] as const;

type Ending = (typeof endings)[number];

type State = Awaited<ReturnType<typeof stateIn>>;

const deletions: ReadonlyArray<readonly [string, ReadonlyArray<DataClass>, State]> = [
  ["of all data", both, "Erased"],
  ["of all data with recordings", every, "Erased"],
  ["of the recordings", ["capture"], "Disconnected"],
  ["of the browser data", ["browser"], "Disconnected"],
  ["of the messages", ["mirror"], "Disconnected"],
];

const deletedAtWrite = (count: number, classes: ReadonlyArray<DataClass>, state: State, ending: Ending) =>
  onDisk("full-delete", async (disk) => {
    const { root } = disk;
    const seams: Seams = { fixture: { carrier: disk.carrier }, ...(ending === "the same call" ? {} : { retry }) };
    const { engine: first, account, other } = await startedIn(root, seams, classes.includes("capture"));
    disk.fillAtWrite(count);
    const answer = await answerOf(first, account, classes);
    const there = isThere(root, account);
    const listed = await stateIn(first, account);
    const restarts = ending === "a restart" || ending === "a restart on the full disk";
    if (restarts) await first.close();
    if (ending === "a restart") disk.free();
    const engine = restarts ? await engineAt(root, seams) : first;
    closers.push(engine.close);
    if (ending === "the retry" || ending === "a restart on the full disk") await Bun.sleep(5 * Duration.toMillis(retry));
    disk.free();
    const again = ending !== "the same call" && answer.done ? undefined : await answerOf(engine, account, classes);
    const isOver = async () => (await stateIn(engine, account)) === state && classes.every((name) => !isThere(root, account)[name]) && (await engine.inFence((fence) => fence.pending)).length === 0;
    const over = await until(() => isOver().catch(() => false));
    const end = await endIn(root, engine, account, other);
    await engine.close();
    return { met: disk.met(), step: { count, answer, there, listed, again: again?.said, over, end } };
  });

describe("the deletion of the data of an account", () => {
  test.each(deletions.flatMap(([what, classes, state]) => endings.map((ending) => [what, ending, classes, state] as const)))(
    "%s on a disk that gets full at any write names no class wrongly, and ends by %s once there is space",
    async (what, ending, classes, state) => {
      const steps = [];
      for (let count = 1; ; count += 1) {
        const { met, step } = await deletedAtWrite(count, classes, state, ending);
        if (!met) break;
        steps.push(step);
      }
      console.log(`The disk got full at ${steps.length} writes of a deletion ${what}, which ends by ${ending}:`);
      for (const { count, answer, there, listed, again, over, end } of steps) console.log(`  write ${count}: ${answer.said}; left ${every.filter((name) => there[name]).join(" and ") || "nothing"}, listed ${listed}${again === undefined ? "" : `; the same call then ${again}`}; ${over ? "over" : "NOT over"}: ${JSON.stringify(end)}`);
      expect(steps.filter(({ answer, there }) => !isTrue(answer, there)).map(({ count, answer, there }) => ({ count, answer, there }))).toEqual([]);
      expect(steps.filter(({ answer, there }) => !answer.done && classes.some((name) => !there[name]))).toEqual([]);
      expect(steps.filter(({ answer, listed }) => answer.said.startsWith("erased") && listed !== "Erased")).toEqual([]);
      expect(steps.map(({ over, end }) => ({ over, state: end.state, there: end.there, pending: end.pending, other: end.other }))).toEqual(
        steps.map(() => ({ over: true, state, there: { capture: false, browser: !classes.includes("browser"), mirror: !classes.includes("mirror") }, pending: [], other: ["Active", "bob"] })),
      );
      expect(steps.length).toBeGreaterThan(0);
    },
    300_000,
  );

  test.each(["Delete", "Erase"] as const)("while another process holds the list at its step %s names no class wrongly, and ends once it is gone", async (step) => {
    const root = scratch("held-delete");
    let armed = false;
    const held = (registry: AccountRegistry): AccountRegistry => ({
      ...registry,
      apply: (account, event) =>
        Effect.suspend(() => {
          if (!armed || event._tag !== step) return registry.apply(account, event);
          armed = false;
          return Effect.acquireUseRelease(Effect.promise(() => holding(root)), () => registry.apply(account, event), (release) => Effect.promise(release));
        }),
    });
    const { engine, account, other } = await startedIn(root, { registry: held });
    armed = true;
    const answer = await answerOf(engine, account, both);
    const there = isThere(root, account);
    const listed = await stateIn(engine, account);
    const again = await answerOf(engine, account, both);
    const end = await endIn(root, engine, account, other);
    console.log(`The list was held at ${step}: ${answer.said}; left ${both.filter((name) => there[name]).join(" and ") || "nothing"}, listed ${listed}; the same call then ${again.said}: ${JSON.stringify(end)}`);
    expect({ right: isTrue(answer, there), state: end.state, there: end.there, pending: end.pending, other: end.other }).toEqual({ right: true, state: "Erased", there: { capture: false, browser: false, mirror: false }, pending: [], other: ["Active", "bob"] });
  }, 60_000);
});
