import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { type Codes, keySessions, lines, type Papers, runPaper, type Slots } from "../../release/registry/ceremony.fixture.ts";
import { offlineKey, onlineKey, type Ring, ringOf, rootBody, rootOf, writeRoots, writeSource } from "../../release/registry/keys.fixture.ts";
import { release, renew } from "../../release/registry/sign.ts";
import { sizeLimit, targetName } from "../../release/registry/site.ts";
import { type Json, sha256, signed, type Signer } from "../../release/tuf/metadata.ts";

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

const read = async (store: string, roots = at("roots"), target: string = targetName, repository = `http://127.0.0.1:${server.port}/1/`) => {
  const child = Bun.spawn([reader, at(store), path.join(roots, "1.root.json"), repository, target, String(sizeLimit)], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
  return exitCode === 0 ? (stdout.split(" ")[0] ?? "") : `refused: ${stderr.trim().split(", backtrace")[0]?.replaceAll(repository, "")}`;
};

const missingTimestamp = 'kind: FileNotFound, url: "metadata/timestamp.json"';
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
  const roots = [rootOf(1, ring, [ring.root[0], ring.root[1]], now)];
  await writeRoots(at("roots"), roots);
  const publish = async (text: string, second = nextSecond()) => {
    const recipes = await writeSource(folder, text);
    await release({ tree, registry: folder, sha256: sha256(recipes), keys: { recipes: ring.recipes.signer, freshness: ring.freshness.signer }, now: second });
    return sha256(recipes);
  };
  const rotate = async (next: Ring) => {
    roots.push(rootOf(roots.length + 1, next, [ring.root[0], ring.root[1], ...next.root.filter((pair) => !ring.root.includes(pair))], now, roots.at(-1)));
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
  await rotate({ ...ring, freshness: onlineKey() });
  await expectRead("another freshness key", await publish("An update."));
  await rotate({ ...ring, recipes: onlineKey() });
  await expectRead("another recipes key", await publish("An update."));
  await rotate({ ...ring, root: [ring.root[1], ring.root[0], offlineKey()] });
  await expectRead("another root key", await publish("An update."));
  await expectRenewal("a renewal under a later root");
  for (const name of ["freshness", "recipes"] as const) {
    await expectRead(`a release from the far future, signed with the stolen ${name} key`, await publish("A foreign state.", now + 300 * 86_400_000));
    await rotate({ ...ring, [name]: onlineKey() });
    await expectRead(`the release after a new root without the stolen ${name} key`, await publish("An update."));
  }
  await expectRead("a withdrawal", await publish("Another reason to withdraw."));

  const sessions = await keySessions(at("key sessions"));
  const online = async () => ({ recipes: await sessions.secret("REGISTRY_RECIPES_KEY-registry-publish"), freshness: await sessions.secret("REGISTRY_FRESHNESS_KEY-registry-publish") });
  let updater = new Uint8Array();
  const updates = async (tree: string, session: string, version: number) => {
    const { snapshot: snapshotKey, timestamp: timestampKey, releases: releasesKey } = sessions.online as Readonly<Record<"snapshot" | "timestamp" | "releases", Signer>>;
    const [metadata, given] = [path.join(tree, "1", "metadata"), Bun.file(path.join(session, "updates", "minisign.pub"))];
    if (await given.exists()) updater = await given.bytes();
    const target = path.join(tree, "1", "targets", `${sha256(updater)}.updater`, "minisign.pub");
    const common = { spec_version: "1.0.0", version, expires: new Date(now + 86_400_000).toISOString().replace(/\.\d+Z$/u, "Z") };
    const snapshot = signed({ _type: "snapshot", ...common, meta: { "targets.json": { version }, "releases.json": { version } } }, [snapshotKey]);
    await Promise.all([metadata, path.dirname(target)].map((directory) => mkdir(directory, { recursive: true })));
    for (let root = 1; root <= version; root += 1) await cp(path.join(session, "updates", `${root}.root.json`), path.join(metadata, `${root}.root.json`));
    await cp(path.join(session, "updates", `${version}.targets.json`), path.join(metadata, `${version}.targets.json`));
    await writeFile(path.join(metadata, `${version}.releases.json`), signed({ _type: "targets", ...common, targets: {} }, [releasesKey]));
    await writeFile(path.join(metadata, `${version}.snapshot.json`), snapshot);
    await writeFile(path.join(metadata, "timestamp.json"), signed({ _type: "timestamp", ...common, meta: { "snapshot.json": { version, length: Buffer.byteLength(snapshot), hashes: { sha256: sha256(snapshot) } } } }, [timestampKey]));
    await writeFile(target, updater);
    await writeFile(path.join(tree, "404.html"), "");
    return sha256(updater);
  };
  const [registryTree, updatesTree, source] = [at("session registry"), at("session updates"), at("session source")];
  const expectSession = async (name: string, version: number, slots: Slots, prepared: Parameters<typeof sessions.prepare>[0], papers?: Papers, codes?: Codes) => {
    const session = await sessions.prepare(prepared);
    const ran = await runPaper(session, { slots, ...(papers === undefined ? {} : { papers }), ...(codes === undefined ? {} : { codes }) });
    await sessions.finish(session);
    const recipes = await writeSource(source, name);
    await writeRoots(path.join(source, "roots"), await Promise.all(Array.from({ length: version }, (_, index) => readFile(path.join(session, "registry", `${index + 1}.root.json`), "utf8"))));
    await release({ tree: registryTree, registry: source, sha256: sha256(recipes), keys: await online(), now: nextSecond() });
    const wanted = { registry: sha256(recipes), updates: await updates(updatesTree, session, version) };
    for (const line of lines) {
      served = line === "registry" ? registryTree : updatesTree;
      const target = line === "registry" ? targetName : "updater/minisign.pub";
      const seen = [await read(`${line} device`, path.join(session, line), target), await read(`fresh ${line} ${name}`, path.join(session, line), target)];
      const passed = seen[1] === wanted[line] && (seen[0] === wanted[line] || seen[0] === "unchanged");
      console.log(`${passed ? "pass" : "FAIL"} ${name}, ${line}`);
      if (!passed) failures.push(`${name}, ${line}: a device reads ${seen[0]}, a new device ${seen[1]}, expected ${wanted[line]}`);
    }
    return { session, ran };
  };
  const made = await expectSession("the first roots of a key session", 1, ["new", "new"], {});
  const expectStop = async (name: string, roots: string, wanted: string) => {
    const unreleased = at("no-release", name.replaceAll(" ", "-"));
    await cp(roots, path.join(unreleased, "metadata"), { recursive: true });
    const seen = await read(`store of ${name}`, roots, targetName, pathToFileURL(`${unreleased}/`).href);
    const passed = seen.includes(wanted);
    console.log(`${passed ? "pass" : "FAIL"} ${name} before the next release`);
    if (!passed) failures.push(`${name} before the next release: ${seen}, expected ${wanted}`);
  };
  const [one, two] = ring.root.map(({ signer }) => signer) as [Signer, Signer, Signer];
  const body = rootBody(1, ring, now);
  const roles = body["roles"] as Readonly<Record<string, Readonly<Record<string, Json>>>>;
  const [good, foreign] = [signed(body, [one, two]), ringOf()];
  const bad = [
    ["a root with one signature too few", [signed(body, [one])], "VerifyTrustedMetadata { source: SignatureThreshold { role: Root, threshold: 2, valid: 1"],
    ["a root that needs three signatures and has two", [signed({ ...body, roles: { ...roles, root: { ...roles["root"], threshold: 3 } } }, [one, two])], "VerifyTrustedMetadata { source: SignatureThreshold { role: Root, threshold: 3, valid: 2"],
    ["a root that has run out", [signed(rootBody(1, ring, now - 3 * 366 * 86_400_000), [one, two])], "ExpiredMetadata { role: Root"],
    ["a second root that the first one did not sign", [good, signed(rootBody(2, foreign, now), [foreign.root[0].signer, foreign.root[1].signer])], "VerifyMetadata { role: Root"],
  ] as const;
  for (const [name, texts, wanted] of bad) {
    await writeRoots(at(name), texts);
    await expectStop(name, at(name), wanted);
  }
  const lostPaper = await expectSession("the roots after a lost paper", 2, ["typed", "new"], { from: made.session }, made.ran.papers, made.ran.codes);
  const lostMac = await expectSession("the roots after a lost Mac", 3, ["typed", "typed"], { from: lostPaper.session, newMac: true }, lostPaper.ran.papers, lostPaper.ran.codes);
  await expectSession("the roots with new online keys", 4, ["absent", "typed"], { from: lostMac.session, newOnline: true }, lostMac.ran.papers, lostMac.ran.codes);
  for (const [name, { session }] of Object.entries({ first: made, second: lostPaper })) for (const line of lines) await expectStop(`the ${name} ${line} root of a key session`, path.join(session, line), missingTimestamp);
} finally {
  await server.stop(true);
  await rm(folder, { recursive: true, force: true });
}
for (const failure of failures) console.error(failure);
process.exitCode = failures.length === 0 ? 0 : 1;
