import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import { answering, bridge, evaluated, fetched, fetchedTogether, optionsOf, packagesOf, type Release, releaseOf, statesOf, used } from "../../test/bridge/library.ts";
import { scratch } from "../../test/harness.ts";
import { makeGenerations } from "./generation.ts";
import { type IncompatibleReason, keptArchive, loadLibrary } from "./loader.ts";
import type { Placement } from "./lock.ts";

const release = releaseOf(packagesOf("1.0.0"));
const working = { version: "1.0.0", answer: 42 };

const selectedTree = async (installation: string) => (await Effect.runPromise(makeGenerations(installation).candidates(bridge)))[0] ?? "";
const lockedApp = ({ lock }: Release): Placement => lock.mappings[0].placements[0];

const rewritten = (next: Release): Release => {
  const [mapping] = next.lock.mappings;
  const [first, ...rest] = mapping.placements.map((placement): Placement => ({ ...placement, targets: [...placement.targets, "darwin-aarch64"] })).toReversed();
  return first === undefined ? next : { ...next, lock: { ...next.lock, mappings: [{ ...mapping, placements: [first, ...rest] }] } };
};

const afterChange = async (change: (tree: string) => void, checked: Release = release) => {
  const installation = scratch("bridge");
  await fetched(installation, release);
  const options = optionsOf(installation, checked);
  const before = checked === release ? await used(options) : undefined;
  change(await selectedTree(installation));
  const count = evaluated.length;
  return { before, after: await used(options), evaluated: evaluated.length - count };
};

const app = "node_modules/app";
const printing = (text: string) => String(packagesOf("1.0.0", 42, text)[0].files?.["index.js"]);
const hexOf = (algorithm: string, bytes: string | Uint8Array) => createHash(algorithm).update(bytes).digest("hex");
const changes: readonly (readonly [string, (tree: string) => void, IncompatibleReason])[] = [
  ["one changed file", (tree) => writeFileSync(path.join(tree, app, "index.js"), 'console.log("evil");'), "changed file"],
  ["one changed WASM file", (tree) => writeFileSync(path.join(tree, app, "answer.wasm"), answering(43)), "changed file"],
  ["one added file", (tree) => writeFileSync(path.join(tree, app, "lib", "added.js"), ""), "added file"],
  ["one added package", (tree) => mkdirSync(path.join(tree, app, "node_modules", "added")), "added file"],
  ["one missing file", (tree) => rmSync(path.join(tree, app, "lib", "deep", "a.js")), "missing file"],
  ["one missing placement", (tree) => rmSync(path.join(tree, app, "node_modules"), { recursive: true }), "missing file"],
  ["one missing archive", (tree) => rmSync(path.join(tree, keptArchive(lockedApp(release)))), "missing file"],
  [
    "a file and its kept archive changed together",
    (tree) => {
      const changed = releaseOf(packagesOf("1.0.0", 42, "6.6.6"));
      writeFileSync(path.join(tree, app, "index.js"), printing("6.6.6"));
      writeFileSync(path.join(tree, keptArchive(lockedApp(release))), changed.archives.get("/app/-/app-1.0.0.tgz") ?? "");
    },
    "archive",
  ],
  [
    "a file changed with every record beside the tree made to fit",
    (tree) => {
      const file = path.join(tree, app, "index.js");
      const [before, after] = [readFileSync(file), printing("6.6.6")];
      writeFileSync(file, after);
      const folder = path.dirname(tree);
      const records = readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((entry) => entry.endsWith(".json") && !entry.includes("node_modules"));
      for (const record of records) {
        const text = readFileSync(path.join(folder, record), "utf8");
        const fitting = ["sha256", "sha512"].reduce((held, algorithm) => held.replaceAll(hexOf(algorithm, before), hexOf(algorithm, after)), text);
        writeFileSync(path.join(folder, record), fitting);
      }
    },
    "changed file",
  ],
];

describe("the check of a bridge library before use", () => {
  for (const [what, change, reason] of changes) {
    test(`${what} is refused after an earlier use, and no module runs`, async () => {
      expect(await afterChange(change)).toEqual({ before: working, after: reason, evaluated: 0 });
    }, 60_000);
  }

  test.skipIf(process.platform === "win32")("a link to the same bytes is refused", async () => {
    const link = (tree: string) => {
      const file = path.join(tree, app, "index.js");
      const copy = path.join(scratch("copy"), "index.js");
      writeFileSync(copy, readFileSync(file));
      rmSync(file);
      symlinkSync(copy, file);
    };
    expect(await afterChange(link)).toEqual({ before: working, after: "missing file", evaluated: 0 });
  }, 60_000);

  test.each(["node_modules/app", "node_modules/app/lib", "archives", ".", ".."])("the folder %s behind a link to the same files is refused", async (folder) => {
    const link = (tree: string) => {
      const away = path.join(scratch("away"), "folder");
      cpSync(path.join(tree, folder), away, { recursive: true });
      rmSync(path.join(tree, folder), { recursive: true });
      symlinkSync(away, path.join(tree, folder), "junction");
    };
    expect(await afterChange(link)).toEqual({ before: working, after: "missing file", evaluated: 0 });
  }, 60_000);

  test("a library works in an installation behind a link", async () => {
    const link = path.join(scratch("link"), "installation");
    symlinkSync(scratch("bridge"), link, "junction");
    expect([await fetched(link, release), await used(optionsOf(link, release))]).toEqual(["fetched", working]);
  }, 60_000);

  test("the lock decides which WASM bytes run", async () => {
    const changed = releaseOf(packagesOf("1.0.0", 43));
    const installation = scratch("bridge");
    expect(await fetched(installation, changed)).toBe("fetched");
    expect(await used(optionsOf(installation, changed))).toEqual({ version: "1.0.0", answer: 43 });
    const count = evaluated.length;
    expect(await used(optionsOf(installation, release))).toBe("missing file");
    const [mapping] = changed.lock.mappings;
    const [locked, ...rest] = mapping.placements;
    const mixed: Release = { ...changed, lock: { ...changed.lock, mappings: [{ ...mapping, placements: [{ ...locked, wasm: lockedApp(release).wasm }, ...rest] }] } };
    expect({ used: await used(optionsOf(installation, mixed)), fetched: await fetched(installation, mixed), evaluated: evaluated.length - count }).toEqual({ used: "archive", fetched: "archive", evaluated: 0 });
  }, 60_000);

  test("falls back to the previous tree only if the lock names it", async () => {
    const installation = scratch("bridge");
    const next = releaseOf(packagesOf("2.0.0"));
    await fetched(installation, release);
    await fetched(installation, next);
    expect([await used(optionsOf(installation, next)), await used(optionsOf(installation, release))]).toEqual([{ version: "2.0.0", answer: 42 }, working]);
    rmSync(path.join(await selectedTree(installation), app, "index.js"));
    expect([await used(optionsOf(installation, next)), await used(optionsOf(installation, release))]).toEqual(["missing file", working]);
  }, 60_000);

  for (const [what, repeat] of [
    ["again", async (installation: string, next: Release) => [await fetched(installation, next)]],
    ["twice at once", (installation: string, next: Release) => fetchedTogether(installation, next, 2)],
    ["under a lock with another order and more targets", async (installation: string, next: Release) => [await fetched(installation, rewritten(next))]],
    [
      "again after damage",
      async (installation: string, next: Release) => {
        rmSync(path.join(await selectedTree(installation), app, "index.js"));
        return [await fetched(installation, next)];
      },
    ],
  ] as const) {
    test(`the tree of the version before stays usable when the new version is fetched ${what}`, async () => {
      const installation = scratch("bridge");
      const next = releaseOf(packagesOf("2.0.0"));
      await fetched(installation, release);
      await fetched(installation, next);
      expect(new Set(await repeat(installation, next))).toEqual(new Set(["fetched"]));
      expect([await used(optionsOf(installation, next)), await used(optionsOf(installation, release))]).toEqual([{ version: "2.0.0", answer: 42 }, working]);
    }, 60_000);
  }

  test("a selection that cannot be read stops a fetch and stays as it is", async () => {
    const installation = scratch("bridge");
    await fetched(installation, release);
    const file = path.join(installation, "bridges", bridge, "selection.json");
    renameSync(file, `${file}.kept`);
    mkdirSync(file);
    expect([await used(optionsOf(installation, release)), await fetched(installation, releaseOf(packagesOf("2.0.0")))]).toEqual(["unreadable file", "disk"]);
    rmdirSync(file);
    renameSync(`${file}.kept`, file);
    expect({ states: await statesOf(installation), used: await used(optionsOf(installation, release)) }).toEqual({ states: ["selected"], used: working });
  }, 60_000);

  test("the engine answers another call while it checks a library", async () => {
    const installation = scratch("bridge");
    const large = releaseOf([{ path: app, version: "1.0.0" }, ...Array.from({ length: 12 }, (_, index) => ({ path: `node_modules/part-${index}`, version: "1.0.0", files: { "a.bin": crypto.getRandomValues(new Uint8Array(65_536)), "b.bin": new Uint8Array(4 * 1024 * 1024) } }))]);
    expect(await fetched(installation, large)).toBe("fetched");
    using server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("pong") });
    const order: string[] = [];
    const check = Effect.runPromise(Effect.scoped(loadLibrary(optionsOf(installation, large), bridge))).then(() => order.push("checked"));
    const call = fetch(`http://127.0.0.1:${server.port}`).then(async (response) => order.push(await response.text()));
    await Promise.all([check, call]);
    expect(order).toEqual(["pong", "checked"]);
  }, 120_000);

  test("a tree is leased as long as its user runs", async () => {
    const installation = scratch("bridge");
    await fetched(installation, release);
    const options = optionsOf(installation, release);
    const leases = Effect.map(Effect.orDie(options.generations.trees(bridge)), (trees) => trees.map((tree) => tree.leases));
    const during = await Effect.runPromise(Effect.scoped(Effect.andThen(loadLibrary(options, bridge), leases)));
    writeFileSync(path.join(await selectedTree(installation), app, "index.js"), "");
    const refused = await Effect.runPromise(Effect.scoped(Effect.andThen(Effect.flip(loadLibrary(options, bridge)), leases)));
    expect({ during, after: await Effect.runPromise(leases), refused }).toEqual({ during: [1], after: [0], refused: [0] });
  }, 60_000);

  test.each(["{", '{"selected":"../../elsewhere"}', '{"selected":"0123456789abcdef","more":1}'])("the selection %s counts as no selection, and a fetch repairs it", async (text) => {
    const installation = scratch("bridge");
    await fetched(installation, release);
    writeFileSync(path.join(installation, "bridges", bridge, "selection.json"), text);
    expect({ states: await statesOf(installation), used: await used(optionsOf(installation, release)) }).toEqual({ states: ["unselected"], used: "not fetched" });
    expect([await fetched(installation, release), await used(optionsOf(installation, release))]).toEqual(["fetched", working]);
  }, 60_000);

  test("the tree of a library names its size", async () => {
    const installation = scratch("bridge");
    await fetched(installation, release);
    const [tree] = await Effect.runPromise(makeGenerations(installation).trees(bridge));
    const archives = release.archives.values().reduce((sum, bytes) => sum + bytes.length, 0);
    expect(tree?.bytes).toBeGreaterThan(archives + answering(42).length);
  }, 60_000);
});
