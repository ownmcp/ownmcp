import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { minisignProblem } from "../minisign.ts";
import { updaterKinds } from "../targets.ts";
import { address, downloads, pages, redirects } from "./addresses.ts";
import { feedOf, type Manifest, manifestIn, packagesIn, stableName, type Trust, treeReader, trustIn } from "./feed.ts";

export const redirectOf = (pathname: string, rules: readonly (typeof redirects)[number][] = redirects): string | undefined => {
  for (const { from, to } of rules) {
    const names: string[] = [];
    const pattern = from.replace(/:([a-z]+)|\*$/gu, (_, name?: string) => {
      names.push(name ?? "splat");
      return name === undefined ? "(.*)" : "([^/]+)";
    });
    const found = new RegExp(`^${pattern}$`, "u").exec(pathname);
    if (found !== null) return names.reduce((target, name, index) => target.replace(`:${name}`, () => found[index + 1] ?? ""), to);
  }
  return undefined;
};

export type Site = { readonly tree: string; readonly files: string; readonly version: string };

export const serve = ({ tree, files, version }: Site) => {
  const hosts = [
    { prefix: `${downloads}v${version}/`, place: "/downloads/", folder: files },
    { prefix: pages, place: "/pages/", folder: tree },
  ] as const;
  const absent = () => new Response("Not found\n", { status: 404 });
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const { pathname, origin } = new URL(request.url);
      const target = redirectOf(pathname);
      if (target !== undefined) {
        const host = hosts.find(({ prefix }) => target.startsWith(prefix));
        return host === undefined ? absent() : Response.redirect(`${origin}${host.place}${target.slice(host.prefix.length)}`, 302);
      }
      const host = hosts.find(({ place }) => pathname.startsWith(place));
      const name = decodeURIComponent(pathname.slice(host?.place.length ?? 0));
      const file = Bun.file(path.join(host?.folder ?? tree, name));
      return host === undefined || name.split("/").includes("..") || !(await file.exists()) ? absent() : new Response(file);
    },
  });
};

const updatesAt = (site: ReturnType<typeof serve>) => new URL("/updates/", site.url).href;

export type Reader = (store: string, from: string, ...request: readonly string[]) => Promise<string>;
export type Reading = { readonly read: Reader; readonly trust: Trust; readonly files: string; readonly manifest: Manifest };

export const readerOf =
  (program: string, root: string): Reader =>
  async (store, from, ...request) => {
    const run = Bun.spawn([program, store, root, from, ...request], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [said, failure, exitCode] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
    if (exitCode !== 0) throw new Error(`The reader of the app refuses ${from}: ${failure.trim().slice(0, 500)}`);
    return said.trim();
  };

const readFeed = async ({ read, trust, files, manifest }: Reading, from: string, store: string) => {
  const answer = await fetch(new URL(stableName, from), { signal: AbortSignal.timeout(30_000) });
  const { version, platforms } = (await answer.json()) as { readonly version: string; readonly platforms: Readonly<Record<string, { readonly url: string; readonly signature: string } | undefined>> };
  if (version !== manifest.version) throw new Error(`${from} offers ${version}, and this run offers ${manifest.version}.`);
  const packages = (await packagesIn(files, manifest)).filter(({ kind }) => updaterKinds.has(kind));
  for (const { system, arch, kind, bytes, sha256, length } of packages) {
    const offered = platforms[`${system}-${arch}-${kind}`];
    const file = new URL(offered?.url ?? from).pathname.split("/").at(-1) ?? "";
    const said = await read(store, from, system, arch, kind, version, file);
    if (said !== `${sha256} ${length}`) throw new Error(`The reader of the app got ${said} for ${file}, and the manifest names ${sha256} ${length}.`);
    const problem = minisignProblem(offered?.signature ?? "", bytes, trust.key);
    if (problem !== undefined) throw new Error(`The signature of ${file} in ${stableName} ${problem}.`);
  }
};

type Devices = { readonly reading: Reading; readonly tree: string; readonly previous: string; readonly address?: string; readonly attempts?: number; readonly wait?: number };

export const readAsDevices = async ({ reading, tree, previous, address: from, attempts = 1, wait = 0 }: Devices) => {
  const { read, files, manifest, trust } = reading;
  const folder = await mkdtemp(path.join(tmpdir(), "ownmcp-devices-"));
  const known = path.join(folder, "known");
  const before = await feedOf(treeReader(previous), trust).catch(() => undefined);
  const sites = [serve({ tree, files, version: manifest.version }), serve({ tree: previous, files, version: manifest.version })] as const;
  try {
    if (before !== undefined) await read(known, updatesAt(sites[1]));
    const place = from ?? updatesAt(sites[0]);
    for (let attempt = 1; ; attempt += 1) {
      try {
        await readFeed(reading, place, path.join(folder, `new-${attempt}`));
        await readFeed(reading, place, known);
        return before?.version;
      } catch (error) {
        console.error(`Attempt ${attempt}: ${error instanceof Error ? error.message : String(error)}`);
        if (attempt >= attempts) throw error;
        await Bun.sleep(wait);
      }
    }
  } finally {
    for (const site of sites) await site.stop(true);
    await rm(folder, { recursive: true, force: true });
  }
};

if (import.meta.main) {
  const [place, program, files, expected, tree, previous, ...rest] = process.argv.slice(2);
  if ((place !== "local" && place !== "public") || program === undefined || files === undefined || expected === undefined || tree === undefined || previous === undefined || rest.length > 0) {
    console.error("Usage: bun release/updates/read.ts <local|public> <reader of the app> <files> <SHA-256 of the manifest> <feed> <feed before it>");
    process.exit(2);
  }
  const tuf = path.join(import.meta.dir, "..", "tuf");
  const reading = { read: readerOf(path.resolve(program), path.join(tuf, "root.json")), trust: await trustIn(tuf), files, manifest: await manifestIn(files, expected) };
  const isPublic = place === "public";
  const before = await readAsDevices({ reading, tree, previous, ...(isPublic ? { address, attempts: 30, wait: 30_000 } : {}) });
  console.log(`A new device and one that knows ${before ?? "no feed"} get ${reading.manifest.version} from ${isPublic ? address : "the new feed"}.`);
}
