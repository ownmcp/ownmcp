import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { offlineKey, onlineKey, type Ring, ringOf, rootOf, writeRoots, writeSource } from "../../release/registry/keys.fixture.ts";
import { release, renew } from "../../release/registry/sign.ts";
import { baseOf, sizeLimit, targetName } from "../../release/registry/site.ts";
import { sha256 } from "../../release/tuf/metadata.ts";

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

const read = async (store: string) => {
  const child = Bun.spawn([reader, at(store), at("roots", "1.root.json"), `http://127.0.0.1:${server.port}/1/`, targetName, String(sizeLimit)], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
  return exitCode === 0 ? (stdout.split(" ")[0] ?? "") : `refused: ${stderr.trim()}`;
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
  const roots = [rootOf(1, ring, [ring.root[0], ring.root[1]], now)];
  await writeRoots(at("roots"), roots);
  const publish = async (text: string, second = nextSecond()) => {
    const recipes = await writeSource(folder, text);
    await release({ tree, registry: folder, sha256: sha256(recipes), base: await baseOf(tree), keys: { recipes: ring.recipes.signer, freshness: ring.freshness.signer }, now: second });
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
} finally {
  await server.stop(true);
  await rm(folder, { recursive: true, force: true });
}
for (const failure of failures) console.error(failure);
process.exitCode = failures.length === 0 ? 0 : 1;
