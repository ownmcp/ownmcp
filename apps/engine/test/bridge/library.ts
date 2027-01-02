import path from "node:path";
import { RecipeVersion } from "@ownmcp.dev/format/registry";
import { Effect, Result } from "effect";
import { contentsOf, openArchive } from "../../src/bridge/fingerprint.ts";
import { makeGenerations } from "../../src/bridge/generation.ts";
import { fetchLibrary, type IntakeOptions } from "../../src/bridge/intake.ts";
import { type BridgeOptions, type Library, loadLibrary } from "../../src/bridge/loader.ts";
import { type BridgeLock, countingRule, lockFormat, npmRegistry, type Placement } from "../../src/bridge/lock.ts";
import { archiveOf, file, packed, tarOf } from "./archives.ts";

export const target = "linux-x86_64";
export const bridge = "whatsapp";

export type Package = { readonly path: string; readonly version: string; readonly files?: Readonly<Record<string, string | Uint8Array>>; readonly manifest?: Readonly<Record<string, unknown>> };

export const answering = (answer: number) =>
  new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 5, 1, 0x60, 0, 1, 0x7f, 3, 2, 1, 0, 7, 10, 1, 6, ...new TextEncoder().encode("answer"), 0, 0, 10, 6, 1, 4, 0, 0x41, answer, 0x0b]);

const nameOf = (placement: string) => placement.slice(placement.lastIndexOf("node_modules/") + "node_modules/".length);

export const placed = ({ path: placement, version, files = {}, manifest = {} }: Package) => {
  const name = nameOf(placement);
  const bytes = packed(tarOf(file("package/package.json", JSON.stringify({ name, version, ...manifest })), ...Object.entries(files).map(([member, body]) => file(`package/${member}`, body))), 0);
  const archive = archiveOf(bytes);
  const members = Result.getOrThrow(openArchive({ name, version, archive }, bytes));
  const address = `${npmRegistry}/${name}/-/${path.posix.basename(name)}-${version}.tgz`;
  return { bytes, locked: { path: placement, name, version, address, archive, ...contentsOf(members), targets: [target] } satisfies Placement };
};

type Mapping = BridgeLock["mappings"][number];
type LockOf<Held extends Mapping> = Omit<BridgeLock, "mappings"> & { readonly mappings: readonly [Held] };
type Released<Held extends Mapping> = { readonly lock: LockOf<Held>; readonly archives: ReadonlyMap<string, Uint8Array> };
export type Release = Released<Extract<Mapping, { readonly library: true }>>;

const pin = { id: bridge, version: RecipeVersion.make("1.0.0"), repository: "ownmcp/ownmcp", commit: "a".repeat(40), member: "mapping.js", sha256: "b".repeat(64) };

export const lockOf = (first: Placement, ...rest: readonly Placement[]): Release["lock"] => ({ format: lockFormat, counting: countingRule, mappings: [{ ...pin, library: true, placements: [first, ...rest] }] });

export const withoutLibrary: Released<Mapping> = { lock: { format: lockFormat, counting: countingRule, mappings: [{ ...pin, library: false, placements: [] }] }, archives: new Map() };

export const evaluated: string[] = [];
Object.assign(globalThis, { bridgeEvaluated: evaluated });

export const packagesOf = (version: string, answer = 42, printed = version): readonly [Package, ...Package[]] => [
  { path: "node_modules/app", version, files: { "index.js": `globalThis.bridgeEvaluated?.push("app"); console.log("${printed}");`, "lib/deep/a.js": "export {};", "answer.wasm": answering(answer) } },
  { path: "node_modules/app/node_modules/part", version: "1.0.0", files: { "index.js": "export default 1;" } },
  { path: "node_modules/part", version: "2.0.0", files: { "index.js": "export default 2;" } },
];

export const releaseOf = ([first, ...rest]: readonly [Package, ...Package[]]): Release => {
  const [head, tail] = [placed(first), rest.map(placed)];
  const archives = new Map([head, ...tail].map(({ bytes, locked }) => [locked.address.slice(npmRegistry.length), bytes]));
  return { lock: lockOf(head.locked, ...tail.map(({ locked }) => locked)), archives };
};

export const registryOf = (archives: ReadonlyMap<string, Uint8Array>, answer: (pathname: string) => Response | undefined = () => undefined) => {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: ({ url }) => {
      const { pathname } = new URL(url);
      const bytes = archives.get(pathname);
      return answer(pathname) ?? (bytes === undefined ? new Response("absent", { status: 404 }) : new Response(bytes));
    },
  });
  return { registry: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
};

export const optionsOf = (installation: string, { lock }: { readonly lock: BridgeLock }): BridgeOptions => ({ generations: makeGenerations(installation), lock, target });

type FetchOptions = Partial<IntakeOptions> & { readonly answer?: (pathname: string) => Response | undefined };

export const fetchedTogether = async (installation: string, release: Released<Mapping>, count: number, { answer, ...options }: FetchOptions = {}) => {
  const { registry, stop } = registryOf(release.archives, answer);
  const fetching = Effect.match(fetchLibrary({ ...optionsOf(installation, release), registry, ...options }, bridge), { onSuccess: () => "fetched" as const, onFailure: ({ reason }) => reason });
  try {
    return await Effect.runPromise(Effect.all(Array.from({ length: count }, () => fetching), { concurrency: "unbounded" }));
  } finally {
    await stop();
  }
};

export const fetched = async (installation: string, release: Released<Mapping>, options: FetchOptions = {}) => (await fetchedTogether(installation, release, 1, options))[0];

const run = async ({ root, wasm }: Library) => {
  const child = Bun.spawn([process.execPath, path.join(root, "node_modules/app/index.js")], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  const version = (await child.stdout.text()).trim();
  const { instance } = await WebAssembly.instantiate(new Uint8Array(wasm[0]?.bytes ?? []));
  const answer = instance.exports["answer"];
  return { version, answer: typeof answer === "function" ? Number(answer()) : undefined };
};

export const used = (options: BridgeOptions) =>
  Effect.runPromise(Effect.scoped(Effect.matchEffect(loadLibrary(options, bridge), { onSuccess: (library) => Effect.promise(async () => (library === undefined ? "no library" : run(library))), onFailure: ({ reason }) => Effect.succeed(reason) })));

export const statesOf = async (installation: string) => (await Effect.runPromise(makeGenerations(installation).trees(bridge))).map(({ state }) => state).toSorted();
