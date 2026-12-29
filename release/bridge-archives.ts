import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Result } from "effect";
import { type Fingerprint, fingerprintOf, lockedFingerprint } from "../apps/engine/src/bridge/fingerprint.ts";
import { npmRegistry, type Placement } from "../apps/engine/src/bridge/lock.ts";
import { archivesFrom, type FetchArchive, frozenTree, measured, type Pin, pinsOf, resolveLockfile } from "./bridge-lock.ts";
import recorded from "./fixtures/bridge-archives.json" with { type: "json" };

type Counted = { readonly placements: readonly string[]; readonly files: number; readonly wasm: readonly string[] };
type Library = { readonly name: string; readonly files: number; readonly pins: readonly Pin[] };

const retained = path.join(import.meta.dir, "fixtures", "linejs-3.6.12");
const linux = ["linux-x86_64"] as const;

const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

const unpacked = async (root: string, placements: readonly Placement[], fetchArchive: FetchArchive) => {
  for (const placement of placements.toSorted((left, right) => left.path.length - right.path.length)) {
    const folder = path.join(root, placement.path);
    await mkdir(folder, { recursive: true });
    const tar = Bun.spawn(["tar", "-xzf", "-", "-C", folder, "--strip-components=1"], { stdin: await fetchArchive(placement.address), stdout: "ignore", stderr: "inherit" });
    if ((await tar.exited) !== 0) throw new Error(`tar refuses the archive of ${placement.path}.`);
  }
};

const countedTree = async (root: string): Promise<Counted> => {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile()).map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"));
  const wasm = await Promise.all(files.filter((file) => file.endsWith(".wasm")).map(async (file) => `${file} ${sha256(await readFile(path.join(root, file)))}`));
  const placements = files.flatMap((file) => /^((?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/@]+)\/package\.json$/u.exec(file)?.[1] ?? []);
  return { placements: placements.toSorted(), files: files.length, wasm: wasm.toSorted() };
};

const countedPrints = (prints: readonly Fingerprint[]): Counted => ({
  placements: prints.map((print) => print.path).toSorted(),
  files: prints.reduce((sum, print) => sum + print.files, 0),
  wasm: prints.flatMap((print) => print.wasm.map(({ member, digest }) => `${print.path}/${member} ${digest.slice("sha256:".length)}`)).toSorted(),
});

export const changedPaths = (locked: readonly Fingerprint[], actual: readonly Fingerprint[]): readonly string[] => {
  const [left, right] = [locked, actual].map((prints) => new Map(prints.map((print) => [print.path, JSON.stringify(print)])));
  return [...new Set([...(left?.keys() ?? []), ...(right?.keys() ?? [])])].filter((placement) => left?.get(placement) !== right?.get(placement));
};

const printsOf = (placements: readonly Placement[], fetchArchive: FetchArchive) =>
  Promise.all(placements.map(async (placement) => Result.getOrThrowWith(fingerprintOf(placement, await fetchArchive(placement.address)), (reason) => new Error(`${placement.path}: ${reason}.`))));

const freshPlacements = async (folder: string, library: string, version: string, fetchArchive: FetchArchive) => {
  await mkdir(folder, { recursive: true });
  await Bun.write(path.join(folder, "package.json"), JSON.stringify({ private: true, dependencies: { [library]: version } }));
  await resolveLockfile(folder);
  return Promise.all(pinsOf(await frozenTree(folder)).map((pin) => measured(pin, fetchArchive)));
};

const check = async (work: string, fetchArchive: FetchArchive) => {
  const libraries: readonly Library[] = [
    ...Object.entries(recorded).map(([name, { files, packages }]) => ({ name, files, pins: packages.map((pin) => ({ ...pin, targets: linux })) })),
    { name: "@evex-dev/linejs 3.6.12", files: 828, pins: pinsOf(await frozenTree(retained)) },
  ];
  const rows = await Promise.all(
    libraries.map(async ({ name, files, pins }) => {
      const placements = await Promise.all(pins.map((pin) => measured(pin, fetchArchive)));
      const root = path.join(work, sha256(new TextEncoder().encode(name)));
      await unpacked(root, placements, fetchArchive);
      const [prints, counted] = [await printsOf(placements, fetchArchive), await countedTree(root)];
      const problems = [
        ...(counted.files === files ? [] : [`${name}: the unpacked tree has ${counted.files} files, and the record has ${files}.`]),
        ...(Bun.deepEquals(countedPrints(prints), counted) ? [] : [`${name}: the fingerprint differs from the unpacked tree.`]),
      ];
      const [, library, version] = /^(\S+) (\S+)$/u.exec(name) ?? [];
      if (library !== "@evex-dev/linejs" || version === undefined) return { line: `${name}: ${prints.length} placements, ${counted.files} files`, problems };
      const fresh = await freshPlacements(path.join(work, `fresh-${version}`), library, version, fetchArchive);
      const changed = changedPaths(placements.map(lockedFingerprint), await printsOf(fresh, fetchArchive));
      if (changed.length === 0) problems.push(`${name}: the fingerprint of a fresh resolution equals the recorded one.`);
      return { line: `${name}: ${prints.length} placements, ${counted.files} files, a fresh resolution changes ${changed.length} paths`, problems };
    }),
  );
  for (const { line } of rows) console.log(line);
  return rows.flatMap(({ problems }) => problems);
};

const onceEach = (fetchArchive: FetchArchive): FetchArchive => {
  const held = new Map<string, Promise<Uint8Array>>();
  return (address) => {
    const bytes = held.get(address) ?? fetchArchive(address);
    held.set(address, bytes);
    return bytes;
  };
};

if (import.meta.main) {
  const work = await mkdtemp(path.join(tmpdir(), "bridge-archives-"));
  try {
    const problems = await check(work, onceEach(archivesFrom(npmRegistry)));
    for (const problem of problems) console.error(problem);
    if (problems.length > 0) process.exitCode = 1;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
