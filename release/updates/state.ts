import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { client, type Get } from "../../scripts/github.ts";
import { minisignProblem } from "../minisign.ts";
import { unreviewedRoot } from "../registry/root.ts";
import { freshnessDays, metadataLimit } from "../registry/site.ts";
import { sha256 } from "../tuf/metadata.ts";
import { address } from "./addresses.ts";
import { type Feed, feedOf, publicReader, stableName, type Trust, trustIn } from "./feed.ts";
import { type Reader, readerOf } from "./read.ts";
import { publishedIn } from "./versions.ts";

export const mostAge = 3;
export const leastLeft = 120;
const day = 86_400_000;

export const isReleased = async (get: Get) => (await publishedIn(get)).length > 0;

const publicFeed = async (from: string, trust: Trust) => {
  const feed = await feedOf(publicReader(from), trust);
  if (feed === undefined) throw new Error(`${from} holds no feed.`);
  return feed;
};

export const dateProblems = ({ root, list, snapshot, releases, timestamp }: Feed, now: number): readonly string[] => {
  const left = (expires: string) => (Date.parse(expires) - now) / day;
  const age = freshnessDays - left(timestamp.signed.expires);
  const ends = Object.entries({ root, list, snapshot, releases }).flatMap(([name, { signed: { version, expires } }]) =>
    left(expires) < leastLeft ? [`The ${name} ${version} ends on ${expires}, in ${left(expires).toFixed(1)} days. Apps take no update after that.`] : [],
  );
  return age > mostAge ? [`timestamp.json is ${age.toFixed(1)} days old. Apps take no update once it is ${freshnessDays} days old.`, ...ends] : ends;
};

export const checkDates = async (from: string, trust: Trust, now: number) => dateProblems(await publicFeed(from, trust), now);

export type Download = (url: string) => Promise<Uint8Array>;
type Reading = { readonly from: string; readonly trust: Trust; readonly read: Reader; readonly download: Download };

export const readPublic = async ({ from, trust, read, download }: Reading) => {
  const web = publicReader(from);
  const foreign = await unreviewedRoot(web, trust.roots);
  if (foreign !== undefined) throw new Error(`${from} holds a valid root ${foreign} that main does not hold. Apps follow it.`);
  const { version } = await publicFeed(from, trust);
  const stable = await web(stableName, metadataLimit);
  const { platforms } = JSON.parse(Buffer.from(stable ?? []).toString("utf8")) as { readonly platforms: Readonly<Record<string, { readonly url: string; readonly signature: string }>> };
  const store = await mkdtemp(path.join(tmpdir(), "ownmcp-device-"));
  try {
    for (const [platform, { url, signature }] of Object.entries(platforms)) {
      const [system = "", arch = "", kind = ""] = platform.split("-");
      const file = new URL(url).pathname.split("/").at(-1) ?? "";
      const said = await read(store, from, system, arch, kind, version, file);
      const bytes = await download(url);
      const found = `${sha256(bytes)} ${bytes.byteLength}`;
      if (said !== found) throw new Error(`The reader of the app got ${said} for ${file}, and ${url} holds ${found}.`);
      const problem = minisignProblem(signature, bytes, trust.key);
      if (problem !== undefined) throw new Error(`The signature of ${file} in ${stableName} ${problem}.`);
    }
  } finally {
    await rm(store, { recursive: true, force: true });
  }
  return { version, platforms: Object.keys(platforms) };
};

const downloaded: Download = async (url) => {
  const answer = await fetch(url, { signal: AbortSignal.timeout(900_000) });
  if (!answer.ok) throw new Error(`${url} answers ${answer.status}.`);
  return new Uint8Array(await answer.arrayBuffer());
};

if (import.meta.main) {
  const [command, program, ...rest] = process.argv.slice(2);
  const tuf = path.join(import.meta.dir, "..", "tuf");
  try {
    if (command === "released" && program === undefined) {
      const released = await isReleased(client(process.env.GH_TOKEN ?? "").get);
      if (!released) console.error("::notice::No version is released, so there is no update feed yet.");
      console.log(`released=${released}`);
    } else if (command === "read" && program !== undefined && rest.length === 0) {
      const { version, platforms } = await readPublic({ from: address, trust: await trustIn(tuf), read: readerOf(path.resolve(program), path.join(tuf, "root.json")), download: downloaded });
      console.log(`A new device gets ${version} from ${address} for ${platforms.join(", ")}.`);
    } else if (command === "dates" && program === undefined) {
      const problems = await checkDates(address, await trustIn(tuf), Date.now());
      for (const problem of problems) console.error(`::error::${problem}`);
      if (problems.length === 0) console.log(`timestamp.json is at most ${mostAge} days old, and every other file has at least ${leastLeft} days left.`);
      process.exitCode = problems.length === 0 ? 0 : 1;
    } else {
      console.error("Usage: bun release/updates/state.ts released\n       bun release/updates/state.ts read <reader of the app>\n       bun release/updates/state.ts dates");
      process.exitCode = 2;
    }
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
