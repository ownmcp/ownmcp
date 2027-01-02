import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Grant } from "@ownmcp.dev/contracts/grant";
import { StorageShown } from "@ownmcp.dev/contracts/storage";
import { accountLayout } from "@ownmcp.dev/browser/profile";
import { makeCaptures } from "@ownmcp.dev/mirror/capture";
import { makeWakes } from "@ownmcp.dev/mirror/changelog";
import { makeHandles, mirrorAcquire } from "@ownmcp.dev/mirror/lifetime";
import { volumeGrowth } from "@ownmcp.dev/mirror/storage-authority";
import { Effect, Layer, Option, Result, Schema } from "effect";
import { type Client, connected } from "../test/actions-client.ts";
import { accountsOf, layerNoPlatform, mirrorOf } from "../test/admission-seams.ts";
import { regranted } from "../test/grants.ts";
import { markerBody, migrationCopy, servicesAt, storedMarker } from "../test/mirror-start.ts";
import { accountFilesOver } from "./account-erasers.ts";
import { actionTools, layerActionsFor } from "./actions.ts";
import { Installed } from "./accounts.ts";
import { Accounts, type AdmissionServices, PlatformTools, WriteJournal } from "./admission.ts";
import { Mirror, type StartedMirror, openFence, positionSecret, storageAt, websiteSecret } from "./daemon.ts";
import { mirrorLayout } from "./mirror-layout.ts";
import { type ActionCaller, actingAs, layerProfiles, owner, Principal, Profiles } from "./profiles.ts";

const child = path.join(import.meta.dir, "..", "test", "mirror-start-child.ts");

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

const installation = async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ownmcp-storage-actions-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
};

const prepared = async (root: string, ...args: ReadonlyArray<string>) => {
  const spawned = Bun.spawn([process.execPath, child, root, ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(spawned.stdout).text(), new Response(spawned.stderr).text(), spawned.exited]);
  return { code, stdout, stderr };
};

const withCopy = async (...accounts: ReadonlyArray<string>) => {
  const root = await installation();
  expect((await prepared(root, "seed")).code).toBe(0);
  for (const account of accounts) expect((await prepared(root, "copy", account, "copy")).stdout).toContain("killed-after-copy");
  return root;
};

const startedAt = (root: string) =>
  Effect.gen(function* () {
    const fence = yield* openFence(root, "retained");
    const rows = yield* fence.lifetimes;
    const handles = yield* makeHandles({ fence, accounts: rows.map((row) => [row.account, row.generation] as const), acquire: mirrorAcquire(mirrorLayout(root).fileOf) });
    const storage = yield* storageAt(handles, fence, root);
    const captures = yield* makeCaptures({ directory: mirrorLayout(root).captures, fence, growth: yield* volumeGrowth([root]) });
    const absent = () => Effect.die(new Error("No account is deleted here."));
    const files = accountFilesOver({ erase: absent, abandon: absent, survey: absent, tidy: absent }, fence);
    return { _tag: "Started", fence, handles, wakes: yield* makeWakes, positionSecret: yield* positionSecret, websiteSecret: yield* websiteSecret, storage, captures, files, accounts: rows.map((row) => row.account), refused: [] } satisfies StartedMirror;
  });

const mcp = (name: string, input: Schema.Json, caller: ActionCaller = actingAs("default")) =>
  Effect.flatMap(actionTools, (tools) => {
    const tool = tools.find((held) => held.definition.name === name);
    if (tool === undefined) return Effect.die(new Error(`No MCP tool is named ${name}.`));
    return Effect.result(Effect.map(tool.run(input), ({ value }) => value).pipe(Effect.provideService(Principal, caller)));
  });

const heldAccounts = Layer.mergeAll(
  accountsOf([{ kind: "account", account: "a", integration: "site" }, { kind: "account", account: "b", integration: "site" }]),
  Layer.succeed(PlatformTools)({ current: Effect.succeed([]) }),
  Layer.succeed(WriteJournal)({ resolve: () => Effect.succeed(Option.none()), find: () => Effect.succeed(Option.none()), list: () => Effect.succeed([]), renewedAt: Effect.succeed(undefined), emptiedAt: () => Effect.succeed(undefined) }),
);

const twoAccounts = Effect.succeed(["a", "b"].map((account, at) => ({ account, integration: "site", number: at + 1, placement: "device", state: "active" as const })));

const installedAccounts = Layer.succeed(Installed)({ known: twoAccounts, ever: twoAccounts, integrationOf: () => Option.none(), formerly: () => Option.none(), usable: () => [], withoutAccounts: () => [] });

const grantOn = (selection: Grant["selection"], entries: Grant["entries"]): Grant => ({ principal: { entry: "stdio", profile: "default" }, selection, newTools: "level", known: [], entries });

const onA = (level: "read" | "readWrite"): Grant["entries"][number] => ({ kind: "account", account: "a", integration: "site", level, exceptions: [] });

const writesOnA = grantOn({ kind: "namedAccounts" }, [onA("readWrite")]);

const served = <A, E>(root: string, program: (client: Client) => Effect.Effect<A, E, AdmissionServices | Mirror>, caller: ActionCaller = owner, seams: Layer.Layer<AdmissionServices> = layerNoPlatform) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const mirror = yield* startedAt(root);
        const profiles = path.join(root, "profiles.json");
        return yield* Effect.scoped(Effect.flatMap(connected, program)).pipe(
          Effect.provide(Layer.mergeAll(layerActionsFor(caller).pipe(Layer.provide(seams)), seams, layerProfiles(profiles).pipe(Layer.provide(seams)))),
          Effect.provideService(Mirror, mirrorOf(mirror)),
        );
      }),
    ).pipe(Effect.provide(servicesAt(root))),
  );

const leaves = (value: unknown): ReadonlyArray<string | number> => {
  if (typeof value === "string" || typeof value === "number") return [value];
  if (Array.isArray(value)) return value.flatMap(leaves);
  if (typeof value === "object" && value !== null) return Object.entries(value).flatMap(([key, inner]) => [key, ...leaves(inner)]);
  return [];
};

const copiesOf = (root: string, account: string) => {
  const copy = migrationCopy(root, account);
  return [copy, `${copy}-wal`, `${copy}-shm`];
};

const selectionId = /^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{22}$/u;

describe("storage show", () => {
  test("lists the destination with its categories and the migration copy under an opaque selection id, on the command line and in desktop control, with no account name, generation, host path or device id", async () => {
    const root = await withCopy("a");
    const seen = await served(root, (client) =>
      Effect.gen(function* () {
        yield* regranted(writesOnA);
        const command = yield* client["storage show"]({});
        const tool = yield* mcp("ownmcp_storage_show", {});
        return { command, tool: Result.isSuccess(tool) ? tool.success : tool.failure };
      }),
      owner,
      heldAccounts,
    );
    const [destination] = seen.command.destinations;
    const device = String(statSync(root).dev);
    const leaked = leaves([seen.command, seen.tool]).filter((leaf) => typeof leaf === "string" && (["a", "b", "g1", "account", "file", "generation", device].includes(leaf) || leaf.includes(root) || leaf.includes("mirror.db")));
    const tool = Schema.decodeUnknownSync(StorageShown)(seen.tool);
    expect({
      tool: { destinations: tool.destinations.map(({ id }) => id), selections: tool.selections },
      destinations: seen.command.destinations.length,
      categories: destination?.categories.flatMap(({ category, files }) => (category === "database" || category === "migrationCopy" ? [[category, files > 0]] : [])).toSorted(),
      databases: destination?.categories.find(({ category }) => category === "database")?.files,
      selections: seen.command.selections.map(({ id, destination: at }) => [selectionId.test(id), at === destination?.id]),
      leaked,
    }).toEqual({
      tool: { destinations: seen.command.destinations.map(({ id }) => id), selections: seen.command.selections },
      destinations: 1,
      categories: [["database", true], ["migrationCopy", true]],
      databases: 2,
      selections: [[true, true]],
      leaked: [],
    });
  });
});

describe("the bytes storage show gives per account", () => {
  const written = (file: string, size: number) => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "x".repeat(size));
  };

  const bytesIn = (target: string): number => (lstatSync(target).isDirectory() ? readdirSync(target).reduce((total, name) => total + bytesIn(path.join(target, name)), 0) : lstatSync(target).size);

  const bytesOf = (targets: ReadonlyArray<string>) => targets.reduce((total, target) => total + bytesIn(target), 0);

  const known = (bytes: StorageShown["other"]["apparent"]) => (typeof bytes === "number" ? bytes : Number.NaN);

  const occupied = async (...copied: ReadonlyArray<string>) => {
    const root = await withCopy(...copied);
    for (const [account, size] of [["a", 11_000], ["b", 13_000], ["removed", 17_000]] as const) {
      const layout = accountLayout(root, account);
      written(path.join(layout.profile, "Default", "Cookies"), size);
      written(path.join(layout.root, "g1", "mirror.db.migration"), 100);
      written(path.join(layout.root, "selector.json.staged"), 10);
    }
    written(path.join(root, "mirror", "removed", "g1", "mirror.db"), 19_000);
    for (const folder of ["profile", "staging", "media"]) written(path.join(root, folder, "file"), 23_000);
    return root;
  };

  const shownTo = (root: string, grant = writesOnA) =>
    served(
      root,
      (client) =>
        Effect.gen(function* () {
          yield* regranted(grant);
          const opensTheStores = client["storage show"]({});
          yield* opensTheStores;
          const byOwner = yield* client["storage show"]({});
          const tool = yield* mcp("ownmcp_storage_show", {});
          const [copies, ofA, ofB] = [bytesOf(copiesOf(root, "a")), bytesOf([path.join(root, "mirror", "a"), accountLayout(root, "a").root]), bytesOf([path.join(root, "mirror", "b"), accountLayout(root, "b").root])];
          return { byOwner, byClient: Schema.decodeUnknownSync(StorageShown)(Result.isSuccess(tool) ? tool.success : tool.failure), copies, ofA, ofB };
        }),
      owner,
      Layer.merge(heldAccounts, installedAccounts),
    );

  test("puts each file in one of the selections, the accounts and the rest, so the three add up to the destinations", async () => {
    const { byOwner, byClient, copies, ofA, ofB } = await shownTo(await occupied("a"));
    const total = (shown: StorageShown) => shown.destinations.reduce((sum, { apparent }) => sum + known(apparent), 0);
    const parts = (shown: StorageShown) => [...shown.selections, ...shown.accounts, shown.other].reduce((sum, { apparent }) => sum + known(apparent), 0);
    const rows = (shown: StorageShown) => shown.accounts.map(({ selector, apparent }) => [selector, apparent]);
    expect({
      selections: byOwner.selections.map(({ apparent }) => apparent),
      owner: rows(byOwner),
      client: rows(byClient),
      ungranted: known(byClient.other.apparent) - known(byOwner.other.apparent),
      sums: [parts(byOwner), parts(byClient)],
    }).toEqual({ selections: [copies], owner: [["a", ofA - copies], ["b", ofB]], client: [["a", ofA - copies]], ungranted: ofB, sums: [total(byOwner), total(byClient)] });
  });

  test.each<readonly [string, Grant["entries"], { readonly offered: boolean; readonly listed: boolean }]>([
    ["readWrite on a alone the copy of a", [onA("readWrite")], { offered: true, listed: true }],
    ["read on a alone no copy", [onA("read")], { offered: false, listed: true }],
    ["no account no copy", [], { offered: false, listed: false }],
  ])("offers a client with %s, counts every other copy in the account row or the rest, and offers the owner both copies", async (_, entries, { offered, listed }) => {
    const root = await occupied("a", "b");
    written(`${migrationCopy(root, "b")}-journal`, 500);
    const { byOwner, byClient, ofA } = await shownTo(root, grantOn({ kind: "namedAccounts" }, entries));
    const [copyOfA, copyOfB] = [bytesOf(copiesOf(root, "a")), bytesOf([...copiesOf(root, "b"), `${migrationCopy(root, "b")}-journal`])];
    const total = byOwner.destinations.reduce((sum, { apparent }) => sum + known(apparent), 0);
    const [selected, inRow] = [offered ? copyOfA : 0, listed ? ofA - (offered ? copyOfA : 0) : 0];
    expect({
      owner: byOwner.selections.map(({ apparent }) => apparent),
      selections: byClient.selections.map(({ apparent }) => apparent),
      accounts: byClient.accounts.map(({ selector, apparent }) => [selector, apparent]),
      other: byClient.other.apparent,
      total: byClient.destinations.reduce((sum, { apparent }) => sum + known(apparent), 0),
    }).toEqual({ owner: [copyOfA, copyOfB], selections: offered ? [copyOfA] : [], accounts: listed ? [["a", inRow]] : [], other: total - selected - inRow, total });
  });

  test("offers no file of a browser profile for removal, also when its name is the name of a temporary copy", async () => {
    const { byOwner, copies } = await shownTo(await occupied("a"));
    expect({
      profile: byOwner.destinations.flatMap(({ categories }) => categories.filter(({ category }) => category === "profile").map(({ files }) => files)),
      selections: byOwner.selections.map(({ apparent }) => apparent),
    }).toEqual({ profile: [10], selections: [copies] });
  });
});

const shown = (root: string) => served(root, (client) => client["storage show"]({}));

describe("storage reclaim", () => {
  test("returns a receipt with the completed selection, the selection whose intent cannot be written as remaining, an unknown id as skipped, and the available bytes of the destination that storage show names", async () => {
    const root = await withCopy("a");
    const [first] = (await shown(root)).selections;
    expect((await prepared(root, "copy", "b", "copy")).stdout).toContain("killed-after-copy");
    const after = await shown(root);
    const second = after.selections.find(({ id }) => id !== first?.id);
    const [slot] = (second?.id ?? "").split(".");
    mkdirSync(path.join(mirrorLayout(root).ledger, `${slot}.json.staged`), { recursive: true });
    const unknown = `${"A".repeat(22)}.${"A".repeat(22)}`;
    const { receipt, attempts } = await served(root, (client) => Effect.all({ receipt: client["storage reclaim"]({ selections: [first?.id ?? "", second?.id ?? "", unknown, unknown] }), attempts: Effect.suspend(() => client["activity device"]({})) }));
    expect(attempts.attempts[0]).toMatchObject({ action: "storage reclaim", asked: 3, outcome: { kind: "returned", completed: 1, remaining: 1, skipped: 1 } });
    expect({ ...receipt, capacity: { destination: receipt.capacity.destination, available: typeof receipt.capacity.available } }).toEqual({
      completed: [first?.id ?? ""],
      remaining: [second?.id ?? ""],
      skipped: [{ id: unknown, reason: "Unknown" }],
      capacity: { destination: after.destinations[0]?.id ?? "", available: "number" },
    });
    expect({ a: copiesOf(root, "a").filter((file) => existsSync(file)).length, b: copiesOf(root, "b").filter((file) => existsSync(file)).length }).toEqual({ a: 0, b: 3 });
  });

  test("retried after a reclaim killed after its first unlink, removes only the recorded files, keeps a repopulated path, a file added after the intent and the selected store", async () => {
    const root = await withCopy("a");
    const [selection] = (await shown(root)).selections;
    const id = selection?.id ?? "";
    expect((await prepared(root, "reclaim", "a", "unlink", id)).stdout).toContain("killed-after-unlink");
    const copies = copiesOf(root, "a");
    const removed = copies.filter((file) => !existsSync(file));
    expect(removed.length).toBe(1);
    for (const file of removed) writeFileSync(file, "repopulated");
    const added = `${migrationCopy(root, "a")}-journal`;
    writeFileSync(added, "added after the intent");
    const receipt = await served(root, (client) => client["storage reclaim"]({ selections: [id] }));
    expect({
      receipt: { completed: receipt.completed, remaining: receipt.remaining, skipped: receipt.skipped },
      left: [...copies, added].filter((file) => existsSync(file)).map((file) => readFileSync(file, "utf8")),
      intents: readdirSync(mirrorLayout(root).ledger),
    }).toEqual({ receipt: { completed: [id], remaining: [], skipped: [] }, left: ["repopulated", "added after the intent"], intents: [] });
    expect(await Effect.runPromise(storedMarker(root, "a", "g1"))).toBe(markerBody("a"));
  });

  test("completes a retry after startup recovery settled the killed reclaim, with a fresh capacity sample of the destination that storage show names", async () => {
    const root = await withCopy("a");
    const before = await shown(root);
    const id = before.selections[0]?.id ?? "";
    expect((await prepared(root, "reclaim", "a", "unlink", id)).stdout).toContain("killed-after-unlink");
    const seen = await served(root, (client) =>
      Effect.gen(function* () {
        const mirror = yield* (yield* Mirror).current;
        const recovered = mirror._tag === "Started" ? yield* mirror.storage.recovered : undefined;
        const receipt = yield* client["storage reclaim"]({ selections: [id] });
        return { recovered: recovered?.completed, receipt };
      }),
    );
    expect({
      recovered: seen.recovered,
      receipt: { ...seen.receipt, capacity: { destination: seen.receipt.capacity.destination, available: typeof seen.receipt.capacity.available } },
      left: copiesOf(root, "a").filter((file) => existsSync(file)),
    }).toEqual({
      recovered: [id],
      receipt: { completed: [id], remaining: [], skipped: [], capacity: { destination: before.destinations[0]?.id ?? "", available: "number" } },
      left: [],
    });
  });

  test("refuses a client profile with desktop control off with GrantDenied and removes no file, and the same call with desktop control on and readWrite on the account returns a receipt", async () => {
    const root = await withCopy("a");
    const [selection] = (await shown(root)).selections;
    const input = { selections: [selection?.id ?? ""] };
    const seen = await served(
      root,
      () =>
        Effect.gen(function* () {
          const profiles = yield* Profiles;
          yield* regranted(writesOnA);
          yield* profiles.setGroup("default", false);
          const off = yield* mcp("ownmcp_storage_reclaim", input);
          const left = copiesOf(root, "a").filter((file) => existsSync(file)).length;
          const intents = existsSync(mirrorLayout(root).ledger) ? readdirSync(mirrorLayout(root).ledger).length : 0;
          yield* profiles.setGroup("default", true);
          const on = yield* mcp("ownmcp_storage_reclaim", input);
          return { off: Result.isFailure(off) ? off.failure : off.success, left, intents, on: Result.isSuccess(on) ? "receipt" : on.failure };
        }),
      owner,
      heldAccounts,
    );
    expect(seen).toEqual({ off: { _tag: "GrantDenied" }, left: 3, intents: 0, on: "receipt" });
  });

  test("refuses a profile with readWrite on a alone a call that also selects the copy of b, before any intent or unlink, and the same profile reclaims the copy of a", async () => {
    const root = await withCopy("a");
    const [ofA] = (await shown(root)).selections;
    expect((await prepared(root, "copy", "b", "copy")).stdout).toContain("killed-after-copy");
    const ofB = (await shown(root)).selections.find(({ id }) => id !== ofA?.id);
    const ids = { a: ofA?.id ?? "", b: ofB?.id ?? "" };
    const left = () => ({ a: copiesOf(root, "a").filter((file) => existsSync(file)).length, b: copiesOf(root, "b").filter((file) => existsSync(file)).length });
    const seen = await served(
      root,
      () =>
        Effect.gen(function* () {
          yield* regranted(writesOnA);
          const both = yield* mcp("ownmcp_storage_reclaim", { selections: [ids.a, ids.b] });
          const afterBoth = { left: left(), intents: existsSync(mirrorLayout(root).ledger) ? readdirSync(mirrorLayout(root).ledger).length : 0 };
          const alone = yield* mcp("ownmcp_storage_reclaim", { selections: [ids.a] });
          return { both: Result.isFailure(both) ? both.failure : both.success, afterBoth, alone: Result.isSuccess(alone) ? alone.success : alone.failure, afterAlone: left() };
        }),
      owner,
      heldAccounts,
    );
    expect(seen).toEqual({
      both: { _tag: "GrantDenied" },
      afterBoth: { left: { a: 3, b: 3 }, intents: 0 },
      alone: { completed: [ids.a], remaining: [], skipped: [], capacity: expect.anything() },
      afterAlone: { a: 0, b: 3 },
    });
  });

  test("refuses a selection that belongs to no account for a profile that writes every account, and the owner gets it skipped as Unknown", async () => {
    const root = await withCopy("a");
    const unowned = `${"A".repeat(22)}.${"A".repeat(22)}`;
    const seen = await served(
      root,
      (client) =>
        Effect.gen(function* () {
          yield* regranted(grantOn({ kind: "allAccounts", defaultLevel: "readWrite" }, []));
          const profile = yield* mcp("ownmcp_storage_reclaim", { selections: [unowned] });
          const byOwner = yield* client["storage reclaim"]({ selections: [unowned] });
          return { profile: Result.isFailure(profile) ? profile.failure : profile.success, owner: byOwner.skipped };
        }),
      owner,
      heldAccounts,
    );
    expect(seen).toEqual({ profile: { _tag: "GrantDenied" }, owner: [{ id: unowned, reason: "Unknown" }] });
  });
});
