import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Arborist, { type Node } from "@npmcli/arborist";
import { Result, Schema } from "effect";
import { checkPlatform } from "npm-install-checks";
import { contentsOf, openArchive } from "../apps/engine/src/bridge/fingerprint.ts";
import { type BridgeLock, countingRule, decodeLock, digestOfIntegrity, isArchiveAddress, lockFormat, mappingPin, npmRegistry, type Placement } from "../apps/engine/src/bridge/lock.ts";
import { bridgeIds } from "./registry/bridge-ids.ts";
import { type Target, targets } from "./targets.ts";

export type Platform = { readonly os: string; readonly cpu: string; readonly libc?: string };

const platforms: Readonly<Record<Target, Platform>> = {
  "darwin-aarch64": { os: "darwin", cpu: "arm64" },
  "windows-x86_64": { os: "win32", cpu: "x64" },
  "linux-x86_64": { os: "linux", cpu: "x64", libc: "glibc" },
};

const npmCli = path.join(import.meta.dir, "..", "node_modules", "npm", "bin", "npm-cli.js");

type Variables = Readonly<Record<string, string | undefined>>;

const lockfiles = ["package.json", "package-lock.json"] as const;

export const resolveLockfile = async (folder: string, { registry = npmRegistry, inherited = process.env, environment = {}, temporary = tmpdir() }: { readonly registry?: string; readonly inherited?: Variables; readonly environment?: Variables; readonly temporary?: string } = {}) => {
  const work = await mkdtemp(path.join(await realpath(temporary), "bridge-lockfile-"));
  try {
    const [project, user, global] = ["project", "user.npmrc", "global.npmrc"].map((name) => path.join(work, name)) as [string, string, string];
    await Promise.all([mkdir(project), writeFile(user, ""), writeFile(global, "")]);
    for (const name of lockfiles) if (existsSync(path.join(folder, name))) await copyFile(path.join(folder, name), path.join(project, name));
    const flags = ["--package-lock-only", "--install-strategy=hoisted", "--strict-peer-deps", "--ignore-scripts", "--no-audit", "--no-fund", `--registry=${registry}`, `--prefix=${project}`, `--userconfig=${user}`, `--globalconfig=${global}`];
    const env = { ...Object.fromEntries(Object.entries(inherited).filter(([name]) => !/^npm_config_/iu.test(name))), ...environment };
    const npm = Bun.spawn([process.execPath, npmCli, "install", ...flags], { cwd: project, env, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
    const [output, exitCode] = await Promise.all([new Response(npm.stderr).text(), npm.exited]);
    if (exitCode !== 0) throw new Error(`npm ends with ${exitCode} in ${folder}: ${output.trim()}`);
    await copyFile(path.join(project, "package-lock.json"), path.join(folder, "package-lock.json"));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
};

export const frozenTree = async (folder: string) => {
  const root = await new Arborist({ path: path.resolve(folder) }).loadVirtual();
  if (root.meta?.originalLockfileVersion !== 3) throw new Error(`${folder} has no package-lock.json of version 3.`);
  return root;
};

const runsOn = ({ package: { os, cpu, libc } }: Node, platform: Platform) => {
  try {
    checkPlatform({ os, cpu, libc }, false, platform);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EBADPLATFORM") return false;
    throw error;
  }
};

const isFilled = (value: unknown) => typeof value === "object" && value !== null && Object.keys(value).length > 0;

const formStops = (node: Node): readonly string[] => [
  ...(node.isLink ? ["is a link"] : []),
  ...(node.name === node.packageName ? [] : [`is an alias of ${node.packageName}`]),
  ...(node.inBundle || node.package["inBundle"] === true ? ["is bundled with another package"] : []),
  ...(isFilled(node.package["bundleDependencies"]) ? ["bundles other packages"] : []),
  ...([node.patched, node.packageExtensionsApplied, node.npmExtensionApplied].some((change) => change !== null && change !== undefined) ? ["is transformed"] : []),
];

export const projected = (root: Node, platform: Platform): readonly Node[] => {
  const selected = new Map<string, Node>();
  const stops = ["overrides", "patchedDependencies", "packageExtensions"].filter((field) => isFilled(root.package[field])).map((field) => `The package.json has ${field}.`);
  const pending = [root];
  for (const node of pending) {
    for (const edge of node.edgesOut.values()) {
      const { to } = edge;
      const edgeName = `${edge.name}, a dependency of ${node.location === "" ? "the package.json" : node.location},`;
      if (edge.type === "dev" || (edge.type === "peerOptional" && !to)) continue;
      if (!to) stops.push(`${edgeName} is absent from the lockfile.`);
      else if (edge.error !== null) stops.push(`${edgeName} does not fit ${to.location} (${edge.error}).`);
      else if (!runsOn(to, platform)) stops.push(...(edge.optional ? [] : [`${edgeName} does not run on ${Object.values(platform).join(" ")}.`]));
      else if (!selected.has(to.location)) {
        selected.set(to.location, to);
        stops.push(...formStops(to).map((stop) => `${to.location} ${stop}.`));
        pending.push(to);
      }
    }
  }
  if (stops.length > 0) throw new Error(stops.join("\n"));
  return [...selected.values()];
};

export type Pin = Omit<Placement, "archive" | "files" | "wasm"> & { readonly integrity: string };

export const pinsOf = (root: Node): readonly Pin[] => {
  const chosen = targets.map((target) => ({ target, nodes: new Set(projected(root, platforms[target])) }));
  return [...new Set(chosen.flatMap(({ nodes }) => [...nodes]))]
    .toSorted((left, right) => (left.location < right.location ? -1 : 1))
    .flatMap((node) => {
      const [first, ...rest] = chosen.flatMap(({ target, nodes }) => (nodes.has(node) ? [target] : []));
      return first === undefined ? [] : [{ path: node.location, name: node.name, version: node.version, address: node.resolved ?? "", integrity: node.integrity ?? "", targets: [first, ...rest] }];
    });
};

export type FetchArchive = (address: string) => Promise<Uint8Array>;

export const archivesFrom =
  (registry: string): FetchArchive =>
  async (address) => {
    const source = address.replace(npmRegistry, registry);
    const unreachable = (reason: string) => new Error(`registry unreachable: ${source} (${reason})`);
    const response = await fetch(source, { redirect: "error", signal: AbortSignal.timeout(120_000) }).catch((error: unknown) => {
      throw unreachable(error instanceof Error ? error.message : String(error));
    });
    if (!response.ok) throw unreachable(`status ${response.status}`);
    return response.bytes().catch((error: unknown) => {
      throw unreachable(error instanceof Error ? error.message : String(error));
    });
  };

export const measured = async ({ integrity, targets: chosen, ...pin }: Pin, fetchArchive: FetchArchive): Promise<Placement> => {
  const digest = Result.getOrThrowWith(digestOfIntegrity(integrity), (reason) => new Error(`${pin.path}: ${reason}.`));
  if (!isArchiveAddress(pin.name, pin.address)) throw new Error(`${pin.path}: the lockfile names no archive of ${pin.name} in ${npmRegistry}.`);
  const bytes = await fetchArchive(pin.address);
  const archive = { mediaType: "application/gzip", size: bytes.length, digest } as const;
  const members = Result.getOrThrowWith(openArchive({ ...pin, archive }, bytes), (reason) => new Error(`${pin.path}: the archive of ${pin.address} is refused (${reason}).`));
  return { ...pin, archive, ...contentsOf(members), targets: chosen };
};

const Bridges = Schema.NonEmptyArray(Schema.Struct({ ...mappingPin, id: Schema.Literals(bridgeIds), packages: Schema.NonEmptyString }));
const decodeBridges = Schema.decodeUnknownResult(Schema.fromJsonString(Bridges), { onExcessProperty: "error", errors: "all" });

export const lockOf = async (bridgesFile: string, fetchArchive: FetchArchive): Promise<string> => {
  const bridges = Result.getOrThrowWith(decodeBridges(await Bun.file(bridgesFile).text()), ({ message }) => new Error(`${bridgesFile}: ${message}`));
  const mappings = await Promise.all(
    bridges.map(async ({ packages, ...mapping }) => {
      const pins = pinsOf(await frozenTree(path.resolve(path.dirname(bridgesFile), packages)));
      return { ...mapping, placements: await Promise.all(pins.map((pin) => measured(pin, fetchArchive))) };
    }),
  );
  const text = `${JSON.stringify({ format: lockFormat, counting: countingRule, mappings }, null, 2)}\n`;
  Result.getOrThrowWith(decodeLock(text), ({ message }) => new Error(`The lock of ${bridgesFile} is refused: ${message}`));
  return text;
};

if (import.meta.main) {
  const [command, source, output, ...rest] = process.argv.slice(2);
  if (command === "resolve" && source !== undefined && output === undefined) await resolveLockfile(source);
  else if (command === "write" && source !== undefined && output !== undefined && rest.length === 0) await Bun.write(output, await lockOf(source, archivesFrom(npmRegistry)));
  else {
    console.error("Usage: bun release/bridge-lock.ts resolve <folder of a package.json> | write <bridges file> <lock file>");
    process.exit(2);
  }
}
