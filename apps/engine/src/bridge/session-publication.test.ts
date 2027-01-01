import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { RecipeVersion } from "@ownmcp.dev/format/registry";
import { Duration, Effect, Result } from "effect";
import { writeOf } from "../../../../packages/core/test/journal-store.ts";
import { endsBefore, scratch } from "../../test/bridge/folder.ts";
import { sessionInFile, twoFormats } from "../../test/bridge/saved.ts";
import { markerBody } from "../../test/mirror-start.ts";
import { integration } from "../../test/platform-engine.ts";
import { type Cut, cutting, type Engine, engineAt, ownFileIn, personOf, publishWith, type Seams } from "../../test/saved-accounts.ts";
import { pauseNameOf, type SignedIn } from "../saved-accounts.ts";
import { savedKeeper } from "./session-store.ts";
import { bridgeStops } from "./stops.ts";

const child = path.join(import.meta.dir, "..", "..", "test", "saved-accounts.ts");

const bridges = bridgeStops([{ id: integration, version: RecipeVersion.make("1.0.0") }]);

const started = async (root: string, seams: Seams = {}) => {
  const engine = await engineAt(root, { bridges, retry: Duration.millis(20), ...seams });
  endsBefore(root, engine.close);
  return engine;
};

const connected = async (root: string, engine: Engine, subject: string, token: string) => {
  const published = await publishWith(root, engine, subject, token);
  if (published._tag !== "Connected") throw new Error(`The publication ended with ${published._tag}.`);
  await engine.store(published.account);
  return published;
};

const identityOf = async (engine: Engine, account: string) => (await engine.rows()).identities.find((held) => held.account === account);

const tokenIn = async (root: string, account: string) => (await sessionInFile(root, account)).keys["token"];

const openingOf = async (engine: Engine, account: string) => {
  const mirror = await engine.mirror();
  if (mirror._tag !== "Started") throw new Error(`The mirror is ${mirror._tag}.`);
  const folder = (await identityOf(engine, account))?.folder ?? "";
  const keeper = savedKeeper({ borrow: mirror.handles.borrow, account, folder, formats: twoFormats });
  return engine.run(Effect.scoped(Effect.map(Effect.result(keeper.opened), Result.match({ onSuccess: () => "opens", onFailure: ({ health }) => health.state }))));
};

const privateFoldersIn = (root: string) => {
  const directory = path.join(root, "bridge-accounts");
  return existsSync(directory) ? readdirSync(directory).map((name) => Buffer.from(name, "hex").toString("utf8")).toSorted() : [];
};

const added = (root: string, engine: Engine, token: string, repairs?: SignedIn["repairs"]) => publishWith(root, engine, "ann", token, repairs).then(({ _tag }): string => _tag, () => "failed");

const until = async (over: () => Promise<boolean>) => {
  for (const deadline = Date.now() + 10_000; Date.now() < deadline && !(await over()); ) await Bun.sleep(20);
  return over();
};

const before = ["connected", "disconnected"] as const;

type Flow = { readonly name: string; readonly before?: (typeof before)[number]; readonly repairs: boolean };

const flows: ReadonlyArray<Flow> = [{ name: "a new person", repairs: false }, ...before.flatMap((state) => [{ name: `an add for a ${state} account`, before: state, repairs: false }, { name: `a repair of a ${state} account`, before: state, repairs: true }])];

const cutsAt = (point: string): ReadonlyArray<Cut> => (point === "the registry" ? ["killBefore", "killAfter", "refuse", "unclearDone", "unclearVoid"] : ["killBefore", "killAfter", "refuse"]);

describe("a cut at any write of a sign-in", () => {
  test.each(flows.map((flow) => [flow.name, flow] as const))("leaves an account that opens, or one that asks for one more sign-in, and no session of an account without a connection: %s", async (_, { before: state, repairs }) => {
    const directory = scratch("session-cuts");
    const base = path.join(directory, "base");
    const first = await engineAt(base, { bridges });
    const other = await connected(base, first, "bea", "other");
    const known = state === undefined ? undefined : await connected(base, first, "ann", "old");
    if (known !== undefined && state === "disconnected") await first.disconnect(known.account);
    const connection = (await first.known()).find((row) => row.account === known?.account)?.held?.connection ?? 0;
    await first.close();

    const broken = new Map<string, string>();
    const seen = new Set<string>();
    const walked = async (at: number, cut?: readonly [number, Cut]) => {
      const root = path.join(directory, `${at}`);
      cpSync(base, root, { recursive: true });
      const { seams, points, dead } = cutting(root, new Map(cut === undefined ? [] : [cut]));
      const engine = await engineAt(root, { bridges, ...seams });
      const ended = await added(root, engine, "new", repairs && known !== undefined ? { account: known.account, connection } : undefined);
      const isConnected = !dead() && ended === "Connected";
      await engine.close();
      const place = cut === undefined ? "no cut" : `${points[cut[0]]}`;
      const wanted = (holds: boolean, text: string) => void (holds || broken.set(text, place));

      const last = await engineAt(root, { bridges, retry: Duration.millis(20) });
      await last.swept();
      const rows = await last.known();
      const account = known?.account ?? rows.find((row) => row.account !== other.account)?.account;
      const held = rows.find((row) => row.account === account)?.held;
      const identities = (await last.rows()).identities;
      wanted(identities.length === rows.length, "an identity without an account");
      wanted(!isConnected || held?._tag === "Active", "a publication that answered Connected is lost");
      wanted((await tokenIn(root, other.account)) === "other" && (await openingOf(last, other.account)) === "opens", "the other account lost its session");
      const folders = identities.map(({ folder }) => folder).toSorted();
      wanted(await until(async () => JSON.stringify(privateFoldersIn(root)) === JSON.stringify(folders)), "a private folder is left or lost");
      if (account !== undefined && held?._tag === "Active") {
        const [token, opening] = [await tokenIn(root, account), await openingOf(last, account)];
        seen.add(`${token} ${opening}`);
        wanted(token === "new" || (token === "old" && state === "connected"), `the account is connected with the session ${token}`);
        wanted(opening === "opens" || (opening === "signed_out" && state === "connected" && !isConnected), `the session of the account is ${opening}`);
        if (opening === "signed_out") {
          await publishWith(root, last, "ann", "newest");
          wanted((await openingOf(last, account)) === "opens" && (await tokenIn(root, account)) === "newest", "one more sign-in does not open the session");
        }
      }
      if (account !== undefined && held?._tag === "Disconnected") {
        seen.add("none");
        wanted(await until(async () => (await tokenIn(root, account)) === undefined), "an account without a connection has a session");
      }
      await last.close();
      return points;
    };
    const points = await walked(0);
    const plans = points.flatMap((point, at) => cutsAt(point).map((cut) => [at, cut] as const));
    const queue = plans.map((cut, at) => () => walked(at + 1, cut));
    await Promise.all(Array.from({ length: 4 }, async () => {
      for (let next = queue.shift(); next !== undefined; next = queue.shift()) await next();
    }));
    expect({ broken: [...broken], isSaved: points.includes("the session"), seen: [...seen].toSorted() }).toEqual({
      broken: [],
      isSaved: true,
      seen: state === undefined ? ["new opens"] : state === "disconnected" ? ["new opens", "none"] : ["new opens", "new signed_out", "old opens"],
    });
  }, 180_000);
});

describe("a process that ends while it saves the next session of a connected account", () => {
  test.each([
    ["before", "signed_out"],
    ["after", "opens"],
  ] as const)("%s the publication leaves the new session, which %s", async (halt, opening) => {
    const root = scratch("session-kill");
    const spawned = Bun.spawn([process.execPath, child, root, halt, "two"], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [output] = await Promise.all([spawned.stdout.text(), spawned.exited]);
    const engine = await started(root);
    await engine.swept();
    const [row] = await engine.known();
    const account = row?.account ?? "";
    const left = { output, state: row?.held?._tag, token: await tokenIn(root, account), opening: await openingOf(engine, account) };
    const again = await publishWith(root, engine, "bob", "three");
    const folder = (await identityOf(engine, account))?.folder ?? "";
    expect({ left, again: again._tag, token: await tokenIn(root, account), opening: await openingOf(engine, account), folders: privateFoldersIn(root), hasFile: existsSync(ownFileIn(root, folder)) }).toEqual({
      left: { output: `killed ${halt} the registry\n`, state: "Active", token: "two", opening },
      again: "Connected",
      token: "three",
      opening: "opens",
      folders: [folder],
      hasFile: true,
    });
  }, 60_000);
});

describe("a repair whose account was disconnected after the proof", () => {
  test("writes no session", async () => {
    const root = scratch("session-late");
    const written: string[] = [];
    const engine = await started(root, { stores: (held) => ({ ...held, saveSession: (account, ...given) => Effect.andThen(Effect.sync(() => void written.push(account)), held.saveSession(account, ...given)) }) });
    const known = await connected(root, engine, "ann", "old");
    await engine.disconnect(known.account);
    expect({ ended: await added(root, engine, "new", known), written, session: await sessionInFile(root, known.account) }).toEqual({ ended: "Refused", written: [known.account], session: { keys: {} } });
  }, 30_000);
});

const fullDisk = { _tag: "StorageFull", store: "accounts", limit: "volume" } as const;

describe("a publication that finds the disk full", () => {
  test("names no account to a new person", async () => {
    const root = scratch("session-new");
    const engine = await started(root, { stores: (held) => ({ ...held, saveSession: (account) => Effect.fail({ ...fullDisk, store: `the mirror of account ${account}` }) }) });
    const error = await publishWith(root, engine, "ann", "new").then(() => undefined, (cause: unknown) => cause);
    expect({ error, known: await engine.known() }).toMatchObject({ error: { _tag: "StorageFull", store: "the mirror of a new account" }, known: [] });
  }, 30_000);

  test("closes the store of an account without a connection, also while its session cannot be deleted", async () => {
    const root = scratch("session-kept");
    let isFull = false;
    const engine = await started(root, {
      retry: Duration.minutes(5),
      registry: (held) => ({ ...held, connect: (...given) => (isFull ? Effect.fail(fullDisk) : held.connect(...given)) }),
      stores: (held) => ({ ...held, endSession: (account) => (isFull ? Effect.fail({ _tag: "StoreLocked" }) : held.endSession(account)) }),
    });
    const { account } = await connected(root, engine, "ann", "old");
    await engine.disconnect(account);
    isFull = true;
    expect({ ended: await added(root, engine, "new"), message: await engine.messageIn(account) }).toEqual({ ended: "failed", message: "refused" });
  }, 30_000);

  test.each(before.flatMap((state) => ([["an add", false], ["a repair", true]] as const).map(([way, repairs]) => [way, state, repairs] as const)))("%s for a %s account ends with the error, and only the store of a connected one stays open", async (_, state, repairs) => {
    const root = scratch("session-full");
    let isFull = false;
    const engine = await started(root, { registry: (held) => ({ ...held, connect: (...given) => (isFull ? Effect.fail(fullDisk) : held.connect(...given)) }) });
    const { account } = await connected(root, engine, "ann", "old");
    if (state === "disconnected") await engine.disconnect(account);
    const connection = (await engine.known()).find((row) => row.account === account)?.held?.connection ?? 0;
    isFull = true;
    const ended = await added(root, engine, "new", repairs ? { account, connection } : undefined);
    const isOpen = state === "connected";
    const message = await engine.messageIn(account);
    const isGone = isOpen || (await until(async () => (await tokenIn(root, account)) === undefined));
    expect({ ended, message, isGone }).toEqual({ ended: "failed", message: isOpen ? markerBody(account) : "refused", isGone: true });
  }, 30_000);
});

describe("the pause of a site", () => {
  test("goes on for a new account at that site, and not for one at another site of the same bridge", async () => {
    const root = scratch("session-sites");
    const engine = await started(root);
    const { origin } = writeOf();
    const [north, south] = ["https://north.example", "https://south.example"];
    await engine.run(engine.saved.prepare(integration));
    await engine.journal((journal) => journal.coolDown(pauseNameOf(integration, north), origin, { until: Date.now() + 3_600_000, untilOrigin: "provider" }));
    const heldAt = async (site: string, subject: string) => {
      const published = await engine.run(Effect.flatMap(engine.saved.prepare(integration, site), (prepared) => engine.saved.publish(prepared, personOf(subject), "several")));
      if (published._tag !== "Connected") throw new Error(`The publication ended with ${published._tag}.`);
      return engine.journal((journal) => Effect.map(Effect.result(journal.cooled(published.account, origin)), Result.isFailure));
    };
    expect({ south: await heldAt(south, "ann"), north: await heldAt(north, "bob") }).toEqual({ south: false, north: true });
  }, 30_000);
});
