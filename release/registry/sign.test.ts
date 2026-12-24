import { afterEach, describe, expect, test } from "bun:test";
import { createPublicKey, verify } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { canonical, type Json, sha256, signed } from "../tuf/metadata.ts";
import { onlineKey, type Pair, type Ring, ringOf, rootOf, writeRoots, writeSource } from "./keys.fixture.ts";
import { expiring, release, renew, Stale } from "./sign.ts";
import { baseOf, servedIn } from "./site.ts";

const day = 86_400_000;
const now = Date.parse("2027-01-10T00:00:00Z");
const versionAfter = (seconds: number) => now / 1000 + seconds;
const unsigned = "The served tree is not one that a release signed.";
type Forged = { version: number };
const folders: string[] = [];
afterEach(async () => {
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

const recipesOf = (reason: string) => new Uint8Array(Buffer.from(`${JSON.stringify({ format: 1, recipes: [], withdrawn: [{ id: "fixture", from: "1.0.0", through: "1.0.3", reason }] })}\n`));

const registry = async (ring: Ring = ringOf()) => {
  const folder = await mkdtemp(path.join(tmpdir(), "ownmcp-registry-"));
  folders.push(folder);
  const [tree, roots] = [path.join(folder, "served"), path.join(folder, "roots")];
  const first = rootOf(1, ring, [ring.root[0], ring.root[2]], now);
  await writeRoots(roots, [first]);
  const publish = async (text: string, { at = now, keys = ring, base, hash }: { readonly at?: number; readonly keys?: Pick<Ring, "recipes" | "freshness">; readonly base?: string; readonly hash?: string } = {}) => {
    const recipes = await writeSource(folder, text);
    await release({ tree, registry: folder, sha256: hash ?? sha256(recipes), base: base ?? (await baseOf(tree)), keys: { recipes: keys.recipes.signer, freshness: keys.freshness.signer }, now: at });
  };
  return { folder, tree, roots, ring, first, publish };
};

const filesIn = async (tree: string) => (await readdir(tree, { recursive: true, withFileTypes: true }).catch(() => [])).filter((entry) => entry.isFile()).map(({ name }) => name).toSorted();
const bytesIn = async (tree: string) => Object.fromEntries(await Promise.all((await readdir(tree, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).map(async ({ parentPath, name }) => [path.relative(tree, path.join(parentPath, name)), sha256(await readFile(path.join(parentPath, name)))] as const)));
const versionsIn = async (tree: string) => {
  const served = await servedIn(tree);
  return [served?.targets.signed.version, served?.snapshot.signed.version, served?.timestamp.signed.version];
};
const signedBy = (text: string, { pem }: Pair) => {
  const { signed, signatures } = JSON.parse(text) as { signed: Json; signatures: { sig: string }[] };
  return signatures.some(({ sig }) => verify(null, Buffer.from(canonical(signed)), createPublicKey(pem), Buffer.from(sig, "hex")));
};
const refusalOf = (work: Promise<unknown>) => work.then(() => "", (error: Error) => error.message);

describe("a release", () => {
  test("serves the exact bytes under their hash, every root and metadata of the two keys", async () => {
    const { tree, publish, ring } = await registry();
    await publish("one");
    const served = await servedIn(tree);
    const hash = sha256(recipesOf("one"));
    expect({
      files: await filesIn(tree),
      bytes: sha256(await readFile(path.join(tree, "1", "targets", `${hash}.recipes.json`))),
      signed: [signedBy(served?.targets.text ?? "", ring.recipes), signedBy(served?.snapshot.text ?? "", ring.recipes), signedBy(served?.timestamp.text ?? "", ring.freshness)],
      expires: [served?.targets, served?.snapshot, served?.timestamp].map((document) => document?.signed.expires),
    }).toEqual({
      files: ["1.root.json", `${versionAfter(0)}.snapshot.json`, `${versionAfter(0)}.targets.json`, "404.html", `${hash}.recipes.json`, "timestamp.json"].toSorted(),
      bytes: hash,
      signed: [true, true, true],
      expires: ["2028-01-10T00:00:00Z", "2028-01-10T00:00:00Z", "2027-01-24T00:00:00Z"],
    });
  });

  test("signs nothing when the build reported the hash of other bytes than the reviewed commit gives", async () => {
    const { tree, publish } = await registry();
    expect({ refusal: await refusalOf(publish("changed", { hash: sha256(recipesOf("one")) })), files: await filesIn(tree) }).toEqual({ refusal: `The reviewed commit gives a recipes.json with the SHA-256 ${sha256(recipesOf("changed"))}, and the build reported ${sha256(recipesOf("one"))}.`, files: [] });
  });

  test("takes each version from the clock, keeps the objects of the release before and is stale after another release", async () => {
    const { tree, publish } = await registry();
    await publish("one");
    const base = await baseOf(tree);
    await publish("two", { at: now + 5000 });
    const files = await filesIn(tree);
    const late = await publish("three", { base, at: now + 9000 }).then(() => undefined, (error: unknown) => error);
    expect({ stale: late instanceof Stale, versions: await versionsIn(tree), files: await filesIn(tree) }).toEqual({ stale: true, versions: [versionAfter(5), versionAfter(5), versionAfter(5)], files });
    expect(files).toEqual(expect.arrayContaining([`${versionAfter(0)}.targets.json`, `${versionAfter(5)}.targets.json`, `${sha256(recipesOf("one"))}.recipes.json`, `${sha256(recipesOf("two"))}.recipes.json`]));
  });

  test("refuses a key that the newest root does not name, and an expired root", async () => {
    const { publish, tree, ring } = await registry();
    const foreign = onlineKey();
    const seen = [
      await refusalOf(publish("one", { keys: { recipes: foreign, freshness: ring.freshness } })),
      await refusalOf(publish("one", { keys: { recipes: ring.recipes, freshness: foreign } })),
      await refusalOf(publish("one", { at: now + 3 * 365 * day })),
    ];
    expect({ seen, files: await filesIn(tree) }).toEqual({ seen: ["The root 1 does not name this key for targets.", "The root 1 does not name this key for timestamp.", "The root 1 expired on 2029-01-10T00:00:00Z."], files: [] });
  });

  test("goes on under a new root with other online keys and refuses the replaced ones", async () => {
    const { tree, roots, ring, first, publish } = await registry();
    await publish("one");
    const next: Ring = { ...ring, recipes: onlineKey(), freshness: onlineKey() };
    await writeRoots(roots, [first, rootOf(2, next, [ring.root[0], ring.root[1]], now, first)]);
    const refused = await refusalOf(publish("one"));
    await publish("one", { keys: next, at: now + 1000 });
    expect({ refused, versions: await versionsIn(tree), roots: (await filesIn(tree)).filter((name) => name.endsWith("root.json")) }).toEqual({ refused: "The root 2 does not name this key for targets.", versions: [versionAfter(1), versionAfter(1), versionAfter(1)], roots: ["1.root.json", "2.root.json"] });
  });

  test("serves the older roots too when the first release has a later one", async () => {
    const { tree, roots, ring, first, publish } = await registry();
    await writeRoots(roots, [first, rootOf(2, ring, [ring.root[0], ring.root[1]], now, first)]);
    await publish("one");
    expect((await filesIn(tree)).filter((name) => name.endsWith("root.json"))).toEqual(["1.root.json", "2.root.json"]);
  });

  test("refuses a root that the keys of the root before it did not sign", async () => {
    const { roots, first, publish, tree } = await registry();
    const foreign = ringOf();
    await writeRoots(roots, [first, rootOf(1, foreign, [foreign.root[0], foreign.root[1]], now).replace('"version": 1', '"version": 2')]);
    expect({ refused: (await refusalOf(publish("one", { keys: foreign }))) !== "", files: await filesIn(tree) }).toEqual({ refused: true, files: [] });
  });

  test("goes on after a stolen key that signed the highest version, once a new root replaces the key", async () => {
    const { tree, roots, ring, first, publish } = await registry();
    await publish("one", { at: now + 300 * day });
    const next: Ring = { ...ring, recipes: onlineKey(), freshness: onlineKey() };
    const blocked = await refusalOf(publish("two", { at: now + day }));
    await writeRoots(roots, [first, rootOf(2, next, [ring.root[0], ring.root[1]], now, first)]);
    await publish("two", { keys: next, at: now + day });
    expect({ blocked: blocked !== "", versions: await versionsIn(tree), files: (await filesIn(tree)).filter((name) => name.endsWith(".targets.json")) }).toEqual({ blocked: true, versions: [versionAfter(86_400), versionAfter(86_400), versionAfter(86_400)], files: [`${versionAfter(86_400)}.targets.json`] });
  });

  test("signs nothing for a second that has already a release", async () => {
    const { tree, publish } = await registry();
    await publish("one");
    const files = await bytesIn(tree);
    const refusals = [await refusalOf(publish("two")), await refusalOf(publish("two", { at: now - 5000 }))];
    expect(refusals.map((text) => text.split(", and a device")[0])).toEqual([0, -5].map((seconds) => `The served version ${versionAfter(0)} is not lower than this second, ${versionAfter(seconds)}`));
    expect(refusals.every((text) => text.includes("Check the clock of the runner.") && text.endsWith("replace the key that signed it with a new root."))).toBe(true);
    expect(await bytesIn(tree)).toEqual(files);
  });

  test("replaces every file that no key signed, whatever version it names, and keeps the repository", async () => {
    const { tree, publish, ring } = await registry();
    await publish("one");
    const signed = await filesIn(tree);
    const metadata = path.join(tree, "1", "metadata");
    const highest = Number.MAX_SAFE_INTEGER;
    const forge = async (name: string, change: (body: Forged) => void) => {
      const document = JSON.parse(await readFile(path.join(metadata, name), "utf8")) as { signed: Forged };
      change(document.signed);
      return JSON.stringify(document);
    };
    const snapshot = await forge(`${versionAfter(0)}.snapshot.json`, (body) => Object.assign(body, { version: highest, meta: { "targets.json": { version: highest } } }));
    const targets = await forge(`${versionAfter(0)}.targets.json`, (body) => void (body.version = highest));
    const timestamp = await forge("timestamp.json", (body) => Object.assign(body, { version: highest, meta: { "snapshot.json": { version: highest, length: Buffer.byteLength(snapshot), hashes: { sha256: sha256(snapshot) } } } }));
    await Promise.all([
      writeFile(path.join(metadata, `${highest}.snapshot.json`), snapshot),
      writeFile(path.join(metadata, `${highest}.targets.json`), targets),
      writeFile(path.join(metadata, `${versionAfter(3)}.targets.json`), "{"),
      writeFile(path.join(metadata, "timestamp.json"), timestamp),
      writeFile(path.join(metadata, "1.root.json"), "{}"),
      writeFile(path.join(tree, "1", "targets", `${"a".repeat(64)}.recipes.json`), "foreign"),
      writeFile(path.join(tree, "1", "targets", `${sha256("foreign")}.recipes.json`), "foreign"),
      writeFile(path.join(tree, "index.html"), "foreign"),
      mkdir(path.join(tree, "404.html.d"), { recursive: true }),
      mkdir(path.join(tree, ".git"), { recursive: true }).then(() => writeFile(path.join(tree, ".git", "HEAD"), "kept")),
    ]);
    await publish("two", { at: now + 3000 });
    expect({ versions: await versionsIn(tree), files: await filesIn(tree), folders: (await readdir(tree)).toSorted(), renewed: await refusalOf(renew(tree, path.dirname(tree), ring.freshness.signer, now + 4000)) }).toEqual({
      versions: [versionAfter(3), versionAfter(3), versionAfter(3)],
      files: [...signed, "HEAD", `${versionAfter(3)}.snapshot.json`, `${versionAfter(3)}.targets.json`, `${sha256(recipesOf("two"))}.recipes.json`].toSorted(),
      folders: [".git", "1", "404.html"],
      renewed: "",
    });
  });
});

describe("the daily renewal", () => {
  test("changes timestamp.json alone, with the next version and 14 more days", async () => {
    const { folder, tree, ring, publish } = await registry();
    await publish("one");
    const before = path.join(folder, "before");
    await cp(tree, before, { recursive: true });
    await renew(tree, folder, ring.freshness.signer, now + day);
    const names = await filesIn(tree);
    const changed = await Promise.all(["1.root.json", `${versionAfter(0)}.snapshot.json`, `${versionAfter(0)}.targets.json`, "timestamp.json"].map((name) => `metadata/${name}`).map(async (name) => ((await readFile(path.join(tree, "1", name))).equals(await readFile(path.join(before, "1", name))) ? [] : [name])));
    expect({ names, changed: changed.flat(), versions: await versionsIn(tree), expires: (await servedIn(tree))?.timestamp.signed.expires }).toEqual({ names: await filesIn(before), changed: ["metadata/timestamp.json"], versions: [versionAfter(0), versionAfter(0), versionAfter(86_400)], expires: "2027-01-25T00:00:00Z" });
  });

  test("refuses the recipes key and a registry without a release", async () => {
    const { folder, tree, ring, publish } = await registry();
    const early = await refusalOf(renew(tree, folder, ring.freshness.signer, now));
    await publish("one");
    expect({ early: early !== "", foreign: await refusalOf(renew(tree, folder, ring.recipes.signer, now + 1000)) }).toEqual({ early: true, foreign: "The root 1 does not name this key for timestamp." });
  });

  test("signs for no tree that a release did not sign as a whole", async () => {
    const { folder, tree, ring, first, publish } = await registry();
    await publish("one");
    const whole = path.join(folder, "whole");
    await cp(tree, whole, { recursive: true });
    const [timestamp, snapshot, targets] = ["timestamp.json", `${versionAfter(0)}.snapshot.json`, `${versionAfter(0)}.targets.json`].map((name) => path.join(tree, "1", "metadata", name));
    const recipes = path.join(tree, "1", "targets", `${sha256(recipesOf("one"))}.recipes.json`);
    const edit = async (file: string | undefined, from: string, to: string) => {
      const text = await readFile(file ?? "", "utf8");
      if (!text.includes(from)) throw new Error(`${file} does not hold ${from}.`);
      await writeFile(file ?? "", text.replace(from, to));
      return [sha256(text), sha256(text.replace(from, to))] as const;
    };
    const attempt = async (change: () => Promise<unknown>) => {
      await change();
      const refusal = await refusalOf(renew(tree, folder, ring.freshness.signer, now + 1000));
      await rm(tree, { recursive: true, force: true });
      await cp(whole, tree, { recursive: true });
      return refusal;
    };
    const foreign = ringOf();
    const seen = {
      snapshot: await attempt(() => edit(snapshot, "2028", "2029")),
      snapshotAndTimestamp: await attempt(async () => {
        const [, hash] = await edit(snapshot, "2028", "2029");
        const { signed: body } = JSON.parse(await readFile(timestamp ?? "", "utf8")) as { signed: { expires: string; meta: { "snapshot.json": { hashes: { sha256: string } } } } };
        body.meta["snapshot.json"].hashes.sha256 = hash;
        await writeFile(timestamp ?? "", signed(body, [ring.freshness.signer]));
      }),
      timestamp: await attempt(() => edit(timestamp, "2027-01-24", "2027-01-25")),
      targets: await attempt(() => edit(targets, "2028", "2029")),
      otherSnapshot: await attempt(async () => {
        const { signed: body } = JSON.parse(await readFile(snapshot ?? "", "utf8")) as { signed: { expires: string } };
        await writeFile(snapshot ?? "", signed({ ...body, expires: "2029-01-01T00:00:00Z" }, [ring.recipes.signer]));
      }),
      secondBody: await attempt(() => edit(targets, "{", '{\n  "signed": {},')),
      foreignField: await attempt(() => edit(targets, "{", '{\n  "foreign": 1,')),
      foreignSignature: await attempt(() => edit(targets, '"signatures": [', '"signatures": [\n    {},')),
      foreignFile: await attempt(() => writeFile(path.join(tree, "index.html"), "foreign")),
      unnamedFile: await attempt(() => writeFile(path.join(tree, "1", "targets", `${sha256("foreign")}.recipes.json`), "foreign")),
      folder: await attempt(() => mkdir(path.join(tree, "1", "targets", "folder"))),
      nestedFile: await attempt(() => writeFile(path.join(tree, "1", "targets", "note.txt"), "foreign")),
      notFound: await attempt(() => writeFile(path.join(tree, "404.html"), "foreign")),
      recipes: await attempt(() => writeFile(recipes, "foreign")),
      absent: await attempt(() => rm(recipes)),
      root: await attempt(() => writeFile(path.join(tree, "1", "metadata", "1.root.json"), rootOf(1, { ...foreign, recipes: ring.recipes, freshness: ring.freshness }, [foreign.root[0], foreign.root[1]], now))),
      unreviewedRoot: await attempt(() => writeFile(path.join(tree, "1", "metadata", "2.root.json"), rootOf(2, ring, [ring.root[0], ring.root[1]], now, first))),
      untouched: await attempt(() => Promise.resolve()),
    };
    expect(seen).toEqual({ snapshot: unsigned, snapshotAndTimestamp: unsigned, timestamp: unsigned, targets: unsigned, otherSnapshot: unsigned, secondBody: unsigned, foreignField: unsigned, foreignSignature: unsigned, foreignFile: unsigned, unnamedFile: unsigned, folder: unsigned, nestedFile: unsigned, notFound: unsigned, recipes: unsigned, absent: unsigned, root: unsigned, unreviewedRoot: unsigned, untouched: "" });
  });

  test("ends with the expiry of timestamp.json, and a release signs a new one", async () => {
    const { folder, tree, ring, publish } = await registry();
    await publish("one");
    const renewAt = (days: number) => refusalOf(renew(tree, folder, ring.freshness.signer, now + days * day));
    const before = await bytesIn(tree);
    const expired = [await renewAt(14), await renewAt(15)];
    expect(await bytesIn(tree)).toEqual(before);
    const inTime = await renewAt(13);
    await publish("two", { at: now + 28 * day });
    const refusal = "The served timestamp.json expired on 2027-01-24T00:00:00Z. A release signs a new one.";
    expect({ expired, inTime, versions: await versionsIn(tree) }).toEqual({ expired: [refusal, refusal], inTime: "", versions: [28, 28, 28].map((days) => versionAfter(days * 86_400)) });
  });

  test("names what expires within 60 days, or 120 days for the root", async () => {
    const { tree, publish } = await registry();
    await publish("one");
    const at = (days: number) => expiring(tree, now + days * day);
    expect({ day305: await at(305), day306: await at(306), day612: (await at(612)).filter((text) => text.includes("root")) }).toEqual({
      day305: [],
      day306: ["targets.json has 59 days left, fewer than 60.", "snapshot.json has 59 days left, fewer than 60."],
      day612: ["1.root.json has 119 days left, fewer than 120."],
    });
  });
});
