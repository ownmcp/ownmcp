import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import { scratch } from "../test/harness.ts";
import { inFenceFile, keysIn, storesIn } from "../test/saved-accounts.ts";
import { began, scriptedBridge, type StepsWorld, until, withBridges, wordOf } from "../test/scripted-steps.ts";

const child = path.join(import.meta.dir, "..", "test", "start-child.ts");

const referenceAt = (number: number) => `${began.toString(16).padStart(12, "0").replace(/^(.{8})/u, "$1-")}-7000-8000-${number.toString(16).padStart(12, "0")}`;

const [mine, earlier] = [referenceAt(1), referenceAt(2)];

const run = async (root: string, attempt: string, subject: string, account = "", halt = "") => {
  const spawned = Bun.spawn([process.execPath, child, root, attempt, subject, account, halt], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [output, errors] = await Promise.all([spawned.stdout.text(), spawned.stderr.text(), spawned.exited]);
  if (output === "") throw new Error(errors);
  return output;
};

const privateFoldersIn = (root: string) => {
  const directory = path.join(root, "bridge-accounts");
  return existsSync(directory) ? readdirSync(directory).map((name) => Buffer.from(name, "hex").toString("utf8")).toSorted() : [];
};

const expectedIn = (root: string, accounts: ReadonlyArray<string>) => {
  const folders = inFenceFile(root, "SELECT folder FROM identity ORDER BY folder").map(([folder]) => String(folder));
  return { known: inFenceFile(root, "SELECT account FROM identity ORDER BY account").map(([account]) => String(account)), folders, stores: accounts.toSorted(), keys: accounts.toSorted(), waiting: 0 };
};

const leftIn = (root: string, accounts: ReadonlyArray<string>) => ({
  known: accounts.toSorted(),
  folders: privateFoldersIn(root),
  stores: storesIn(root).toSorted(),
  keys: keysIn(root),
  waiting: inFenceFile(root, "SELECT attempt FROM candidate").length + inFenceFile(root, "SELECT folder FROM removal").length,
});

const numbersIn = (world: StepsWorld) => Effect.map(Effect.orDie(world.registry.known), (rows) => new Map(rows.map(({ account, held }) => [account, held?.connection ?? 0])));

const placesOf = (steps: ReadonlyArray<string>) => [...steps.map((step) => `before ${step}`), ...steps.filter((step) => /^(?:private folder|store: bridge_session) /u.test(step)).map((step) => `after ${step}`)];

const isOfIndex = (step: string) => /^store: (?:search_\w+|change_log) /u.test(step);

const started = ["register: candidate #1", "key #1", "store: ownmcp_store #1", "store: effect_sql_migrations coverage change_log entity #1", "private folder #1"];

const published = ["register: sign_in_start candidate #1", "register: sign_in_start #2"];

describe("a process that ends between two steps of a sign-in with an attempt of the caller", () => {
  test.each([
    ["a new account", "new", ["register: identity proof lifetime candidate #1", "register: lifetime #1", "store: bridge_session #1"], published],
    ["a repair of a connected account", "connected", ["register: identity proof candidate #1", "store: bridge_session #1"], ["register: sign_in_start removal candidate #1", "register: removal #1", "register: sign_in_start #2"]],
    ["a repair of a disconnected account", "disconnected", ["register: erasure #1", "register: identity proof candidate #1", "register: lifetime #1", "store: bridge_session #1"], ["register: sign_in_start removal candidate #1", "register: removal #1", "register: sign_in_start #2"]],
  ] as const)("leaves no folder, store or key of its own and tells the sign-in connected only if the account is: %s", async (_, state, claimed, finished) => {
    const directory = scratch("start-kills");
    const base = path.join(directory, "base");
    await run(base, earlier, state === "new" ? "bea" : "ann");
    const { account, before } = await withBridges("start-kills", { relay: scriptedBridge({ accounts: "several" }) }, (world) =>
      Effect.gen(function* () {
        const [held = ""] = yield* world.accounts;
        if (state === "disconnected") yield* world.disconnect(held);
        return { account: state === "new" ? undefined : held, before: yield* numbersIn(world) };
      }), { root: base, at: began + 1_000 });

    const walked = async (halt: string, at: number) => {
      const root = path.join(directory, `${at}`);
      cpSync(base, root, { recursive: true });
      const output = await run(root, mine, "ann", account, halt);
      if (halt === "") return { output, told: "" };
      const bridge = scriptedBridge({ accounts: "several" });
      return withBridges("start-kills", { relay: bridge }, (world) =>
        Effect.gen(function* () {
          const told = wordOf(yield* world.follow(mine));
          const again = told === "ReceiptUnavailable" ? told : wordOf(yield* world.asks(account === undefined ? { integration: "relay" } : { account }, mine));
          const after = yield* numbersIn(world);
          const accounts = [...after.keys()];
          yield* until(Effect.sync(() => Bun.deepEquals(leftIn(root, accounts), expectedIn(root, accounts)))).pipe(Effect.ignoreCause);
          expect({ halt, output, again, runs: bridge.runs.length, left: leftIn(root, accounts) }).toEqual({ halt, output: `killed ${halt}`, again: told, runs: 0, left: expectedIn(root, accounts) });
          const moves = [...after].flatMap(([held, number]) => (number === before.get(held) ? [] : [number - (before.get(held) ?? 0)]));
          expect({ halt, moves }).toEqual({ halt, moves: told === "connected" ? [1] : [] });
          return { output, told };
        }), { root, at: began + 5_000 });
    };

    const steps = (JSON.parse((await walked("", 0)).output) as ReadonlyArray<string>).filter((step) => !isOfIndex(step));
    const places = placesOf(steps);
    const queue = places.map((place, at) => async () => [place, (await walked(place, at + 1)).told] as const);
    const told = new Map<string, string>();
    await Promise.all(Array.from({ length: 4 }, async () => {
      for (let next = queue.shift(); next !== undefined; next = queue.shift()) told.set(...(await next()));
    }));
    const order = ["register: sign_in_start #1", ...started, ...claimed, ...finished];
    expect({ steps, told: Object.fromEntries(told) }).toEqual({
      steps: order,
      told: Object.fromEntries(placesOf(order).map((place) => [place, place === "before register: sign_in_start #1" ? "ReceiptUnavailable" : finished.some((step) => place === `before ${step}`) ? "connected" : "cancelled"])),
    });
  }, 120_000);
});
