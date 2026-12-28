import { createPrivateKey } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { newKey, type Ring, ringOf, rootBody, rootOf, writeRoots, writeSource } from "../../release/registry/keys.fixture.ts";
import { copyMacbook, type Line, lines, lose, type Macbook, newMacbook, startAgain } from "../../release/registry/macbook.fixture.ts";
import { release, renew } from "../../release/registry/sign.ts";
import { sizeLimit, targetName } from "../../release/registry/site.ts";
import { type Body, type Json, sha256, signed, type Signer, signerOf } from "../../release/tuf/metadata.ts";

const [reader] = process.argv.slice(2);
if (reader === undefined) {
  console.error("Usage: bun scripts/release/registry-drill.ts <built example check of ownmcp-trust>");
  process.exit(2);
}

const folder = await mkdtemp(path.join(tmpdir(), "ownmcp-registry-drill-"));
const at = (...names: readonly string[]) => path.join(folder, ...names);
const now = Date.now();
let passedSeconds = -60;
const nextSecond = () => now + ++passedSeconds * 1000;
let served = at("served");
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: async (request) => {
    const file = Bun.file(path.join(served, new URL(request.url).pathname));
    return (await file.exists()) ? new Response(file) : new Response(Bun.file(path.join(served, "404.html")), { status: 404 });
  },
});

const read = async (store: string, first = at("roots", "1.root.json"), target: string = targetName, repository = `http://127.0.0.1:${server.port}/1/`) => {
  const child = Bun.spawn([reader, at(store), first, repository, target, String(sizeLimit)], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
  return exitCode === 0 ? (stdout.split(" ")[0] ?? "") : `refused: ${stderr.trim().split(", backtrace")[0]?.replaceAll(repository, "")}`;
};

const failures: string[] = [];
const expectRead = async (name: string, wanted: string) => {
  const [device, fresh] = [await read("device"), await read(`fresh ${name}`)];
  const passed = [device, fresh].every((seen) => seen === wanted);
  console.log(`${passed ? "pass" : "FAIL"} ${name}`);
  if (!passed) failures.push(`${name}: a device reads ${device}, a new device ${fresh}, expected ${wanted}`);
};

try {
  const tree = at("served");
  let ring: Ring = ringOf();
  const roots = [rootOf(1, ring, now)];
  await writeRoots(at("roots"), roots);
  const publish = async (text: string, second = nextSecond()) => {
    const recipes = await writeSource(folder, text);
    await release({ tree, registry: folder, sha256: sha256(recipes), keys: { recipes: ring.recipes.signer, freshness: ring.freshness.signer }, now: second });
    return sha256(recipes);
  };
  const rotate = async (next: Ring) => {
    roots.push(rootOf(roots.length + 1, next, now, ring.root));
    ring = next;
    await writeRoots(at("roots"), roots);
  };

  await expectRead("a first release", await publish("The first state."));
  const update = await publish("An update.");
  await expectRead("an update", update);
  const expectRenewal = async (name: string) => {
    await cp(tree, at(name), { recursive: true });
    await renew(tree, folder, ring.freshness.signer, nextSecond());
    await expectRead(name, update);
    served = at(name);
    const [old, fresh] = [await read("device"), await read(`fresh before ${name}`)];
    const refusedAlone = old.startsWith("refused: ") && fresh === update;
    console.log(`${refusedAlone ? "pass" : "FAIL"} the state before ${name}`);
    if (!refusedAlone) failures.push(`the state before ${name}: a device reads ${old}, a new device ${fresh}`);
    served = tree;
  };
  await expectRenewal("a daily renewal");
  await rotate({ ...ring, freshness: newKey() });
  await expectRead("another freshness key", await publish("An update."));
  await rotate({ ...ring, recipes: newKey() });
  await expectRead("another recipes key", await publish("An update."));
  await rotate({ ...ring, root: newKey() });
  await expectRead("another root key", await publish("An update."));
  await expectRenewal("a renewal under a later root");
  for (const name of ["freshness", "recipes"] as const) {
    await expectRead(`a release from the far future, signed with the stolen ${name} key`, await publish("A foreign state.", now + 300 * 86_400_000));
    await rotate({ ...ring, [name]: newKey() });
    await expectRead(`the release after a new root without the stolen ${name} key`, await publish("An update."));
  }
  await expectRead("a withdrawal", await publish("Another reason to withdraw."));

  const expectStop = async (name: string, roots: string, wanted: string) => {
    const unreleased = at("no-release", name.replaceAll(" ", "-"));
    await cp(roots, path.join(unreleased, "metadata"), { recursive: true });
    const seen = await read(`store of ${name}`, path.join(roots, "1.root.json"), targetName, pathToFileURL(`${unreleased}/`).href);
    const passed = seen.includes(wanted);
    console.log(`${passed ? "pass" : "FAIL"} ${name} before the next release`);
    if (!passed) failures.push(`${name} before the next release: ${seen}, expected ${wanted}`);
  };
  const body = rootBody(1, ring, now);
  const roles = body["roles"] as Readonly<Record<string, Readonly<Record<string, Json>>>>;
  const owner = ring.root.signer;
  const bad = [
    ["a root without a signature", [signed(body, [])], "VerifyTrustedMetadata { source: SignatureThreshold { role: Root, threshold: 1, valid: 0"],
    ["a root that needs two signatures and has one", [signed({ ...body, roles: { ...roles, root: { ...roles["root"], threshold: 2 } } }, [owner])], "VerifyTrustedMetadata { source: SignatureThreshold { role: Root, threshold: 2, valid: 1"],
    ["a root that has run out", [signed(rootBody(1, ring, now - 3 * 366 * 86_400_000), [owner])], "ExpiredMetadata { role: Root"],
    ["a second root that the first one did not sign", [signed(body, [owner]), rootOf(2, ringOf(), now)], "VerifyMetadata { role: Root"],
  ] as const;
  for (const [name, texts, wanted] of bad) {
    await writeRoots(at(name), texts);
    await expectStop(name, at(name), wanted);
  }

  type Online = Readonly<Record<"targets" | "snapshot" | "timestamp" | "releases", Signer>>;
  const onlineOf = async (macbook: Macbook, line: Line, end = ""): Promise<Online> => {
    const key = (name: string) => macbook.secret(`${line === "registry" ? "registry-publish" : "app-release"}${end}`, name);
    if (line === "updates") return { targets: await rootKeyOf(macbook, line), snapshot: await key("UPDATES_SNAPSHOT_KEY"), timestamp: await key("UPDATES_TIMESTAMP_KEY"), releases: await key("UPDATES_RELEASES_KEY") };
    const recipes = await key("REGISTRY_RECIPES_KEY");
    return { targets: recipes, snapshot: recipes, timestamp: await key("REGISTRY_FRESHNESS_KEY"), releases: recipes };
  };
  const rootKeyOf = async (macbook: Macbook, line: Line) => {
    const { signed } = JSON.parse((await rootTexts(macbook, line)).at(-1) ?? "") as { readonly signed: { readonly roles: { readonly root: { readonly keyids: readonly string[] } } } };
    const held = (await macbook.heldIn("vault", line)).map(({ text }) => signerOf(createPrivateKey({ key: Buffer.from(text, "hex"), format: "der", type: "pkcs8" })));
    const key = held.find(({ keyid }) => keyid === signed.roles.root.keyids[0]);
    if (key === undefined) throw new Error(`The vault does not hold the root key of ${line}.`);
    return key;
  };
  const rootTexts = async ({ release: folders }: Macbook, line: Line) => {
    const folder = path.join(folders[line], "roots");
    const count = (await readdir(folder)).filter((name) => name.endsWith(".root.json")).length;
    return Promise.all(Array.from({ length: count }, (_, index) => readFile(path.join(folder, `${index + 1}.root.json`), "utf8")));
  };
  const targetOf = { registry: targetName, updates: "updater/minisign.pub" } as const;
  const serveTree = async (macbook: Macbook, line: Line, online: Online, texts?: readonly string[]) => {
    const roots = texts ?? (await rootTexts(macbook, line));
    const version = Math.floor(nextSecond() / 1000);
    const tree = await mkdtemp(at("tree-"));
    const metadata = path.join(tree, "1", "metadata");
    const bytes = line === "registry" ? Buffer.from(`The state ${version}.`) : await readFile(path.join(macbook.release.updates, "minisign.pub"));
    const hash = sha256(bytes);
    const target = path.join(tree, "1", "targets", ...(line === "registry" ? [`${hash}.recipes.json`] : [`${hash}.updater`, "minisign.pub"]));
    const list = (await readdir(path.join(macbook.release[line], "roots"))).filter((name) => name.endsWith(".targets.json")).toSorted().at(-1);
    const common = { spec_version: "1.0.0", version, expires: new Date(now + 86_400_000).toISOString().replace(/\.\d+Z$/u, "Z") };
    const targetsVersion = line === "registry" ? version : Number(list?.split(".")[0]);
    const write = (name: string, body: Body, signer: Signer) => {
      const text = signed(body, [signer]);
      return writeFile(path.join(metadata, name), text).then(() => text);
    };
    await Promise.all([metadata, path.dirname(target)].map((directory) => mkdir(directory, { recursive: true })));
    await writeRoots(metadata, roots);
    if (list !== undefined) await cp(path.join(macbook.release.updates, "roots", list), path.join(metadata, list));
    else await write(`${version}.targets.json`, { _type: "targets", ...common, targets: { [targetName]: { length: bytes.length, hashes: { sha256: hash } } } }, online.targets);
    if (line === "updates") await write(`${version}.releases.json`, { _type: "targets", ...common, targets: {} }, online.releases);
    const snapshot = await write(`${version}.snapshot.json`, { _type: "snapshot", ...common, meta: { "targets.json": { version: targetsVersion }, ...(line === "updates" ? { "releases.json": { version } } : {}) } }, online.snapshot);
    await write("timestamp.json", { _type: "timestamp", ...common, meta: { "snapshot.json": { version, length: Buffer.byteLength(snapshot), hashes: { sha256: sha256(snapshot) } } } }, online.timestamp);
    await writeFile(target, bytes);
    await writeFile(path.join(tree, "404.html"), "");
    served = tree;
    return hash;
  };
  const keys = async (macbook: Macbook, words: string, at = now) => {
    const { exitCode, stderr } = await macbook.keys(words, { now: at });
    if (exitCode !== 0) throw new Error(`keys.ts ${words}: ${stderr}`);
  };
  const report = (name: string, passed: boolean, seen: readonly string[]) => {
    console.log(`${passed ? "pass" : "FAIL"} ${name}`);
    if (!passed) failures.push(`${name}: ${seen.join(", ")}`);
  };
  const seenBy = (macbook: Macbook, line: Line, devices: readonly string[]) => Promise.all(devices.map((device) => read(`${device} ${line}`, path.join(macbook.release[line], "root.json"), targetOf[line])));
  const expectTaken = async (name: string, macbook: Macbook, line: Line, devices: readonly string[], end = "") => {
    const hash = await serveTree(macbook, line, await onlineOf(macbook, line, end));
    const seen = await seenBy(macbook, line, devices);
    report(`${name}, ${line}`, seen.every((text, index) => text === hash || (text === "unchanged" && index === 0 && line === "updates")), seen);
  };
  const expectRefused = async (name: string, macbook: Macbook, line: Line, wanted: string, online: Online, texts?: readonly string[]) => {
    await serveTree(macbook, line, online, texts);
    const seen = await seenBy(macbook, line, ["installed", `new ${name}`]);
    report(`${name}, ${line}`, seen.every((text) => text.startsWith("refused: ") && text.includes(wanted)), seen);
  };
  const macbook = await newMacbook(at("macbook"));
  await keys(macbook, "make");
  for (const line of lines) {
    await expectTaken("the first root of make", macbook, line, ["installed", "first"]);

    const roots = await rootTexts(macbook, line);
    for (const [lost, other] of [["vault", "keychain"], ["keychain", "vault"]] as const) {
      await lose(macbook, line, [lost]);
      await keys(macbook, "check");
      await lose(macbook, line, [other]);
      await keys(macbook, "check");
    }
    report(`the same root after a lost copy, ${line}`, (await rootTexts(macbook, line)).join() === roots.join(), []);
    await expectTaken("a release after a lost copy", macbook, line, ["installed", "after a lost copy"]);

    await keys(macbook, `renew ${line}`);
    await expectTaken("a root with a new date alone", macbook, line, ["installed", "after a new date"]);

    const stolenRoot = await rootKeyOf(macbook, line);
    await keys(macbook, `renew ${line} --root --online`);
    await expectTaken("the root after a leaked root key", macbook, line, ["installed", "after a leaked root key"]);
    const held = await rootTexts(macbook, line);
    const thief = ringOf();
    const forged = signed(rootBody(held.length + 1, thief, now), [thief.root.signer, stolenRoot]);
    await expectRefused("a root of a thief with the replaced key", macbook, line, "VerifyMetadata { role: Root", await onlineOf(macbook, line), [...held, forged]);

    const stolen = await onlineOf(macbook, line);
    await keys(macbook, `renew ${line} --online`);
    await expectTaken("the root after a leaked online key", macbook, line, ["installed", "after a leaked online key"]);
    const right = await onlineOf(macbook, line);
    for (const role of ["timestamp", "snapshot"] as const) await expectRefused(`a stolen ${role} key`, macbook, line, `VerifyMetadata { role: ${role === "timestamp" ? "Timestamp" : "Snapshot"}`, { ...right, [role]: stolen[role] });
    await expectRefused(`a stolen ${line === "registry" ? "recipes" : "releases"} key`, macbook, line, "VerifyMetadata { role: Targets", { ...right, [line === "registry" ? "targets" : "releases"]: stolen.releases });
  }

  const old = await newMacbook(at("old macbook"));
  await keys(old, "make", now - 3 * 366 * 86_400_000);
  for (const line of lines) {
    await expectStop(`the ${line} root of make after its date`, path.join(old.release[line], "roots"), "ExpiredMetadata { role: Root");
    await keys(old, `renew ${line}`);
    await expectTaken("a new date after the old one has passed", old, line, ["late"]);
  }

  for (const [line, other] of [["registry", "updates"], ["updates", "registry"]] as const) {
    const [before, after] = [await copyMacbook(macbook, at(`macbook before ${line}`)), await copyMacbook(macbook, at(`macbook after ${line}`))];
    await startAgain(after, line);
    await keys(after, "make");
    await cp(path.join(after.state, "secrets"), path.join(before.state, "secrets"), { recursive: true, force: true });
    await expectTaken(`a release for installed apps after both copies of ${line} were lost`, before, line, ["installed", `old ${line}`]);
    await expectTaken(`a release of the other line after both copies of ${line} were lost`, after, other, ["installed"]);
    await expectTaken("a new first root after both copies were lost, in a new folder", after, line, ["other"], "-2");
    const [seen = ""] = await seenBy(after, line, ["installed"]);
    report(`a new first root after both copies were lost, in the old folder, ${line}`, seen.includes("VerifyMetadata {"), [seen]);
  }
} finally {
  await server.stop(true);
  await rm(folder, { recursive: true, force: true });
}
for (const failure of failures) console.error(failure);
process.exitCode = failures.length === 0 ? 0 : 1;
