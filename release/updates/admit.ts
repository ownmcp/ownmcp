import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { client, field, type Get } from "../../scripts/github.ts";
import { sha256 } from "../tuf/metadata.ts";
import { manifestName, publisher, repository } from "./addresses.ts";
import { type Feed, feedOf, type Manifest, manifestIn, numberOf, packagesIn, treeReader, trustIn } from "./feed.ts";
import { problemsOf, type Stores, type StoresOf, storesAt, storesHere } from "./stores.ts";
import { isHigher, isStopped, isVersion, publishedIn } from "./versions.ts";

const bot = "github-actions[bot]";
const checkout = path.join(import.meta.dir, "..", "..");
const stopOf = (condition: boolean, message: string) => {
  if (condition) throw new Error(message);
};

type Start = { readonly get: Get; readonly commit: string; readonly actor: string; readonly feed: Pick<Feed, "version" | "releases"> | undefined; readonly run: string; readonly attempt: number };

const checkStart = async ({ get, commit, actor, feed, run }: Start, isFeedChecked: boolean, next: string, input = "") => {
  stopOf(actor === "" || actor === bot, "A person or an agent with write access starts publish.yml. This start came from a workflow.");
  if (isFeedChecked && feed !== undefined) {
    const started = Date.parse(String(field((await get(`repos/${repository}/actions/runs/${run}`)).body, "created_at")));
    stopOf(!(feed.releases.signed.version * 1000 < started), `The branch served offers ${feed.version} since this run started. To publish that again, start publish.yml with offer: ${feed.version}. ${next}`);
  }
  const newest = field(field(await get(`repos/${repository}/git/ref/heads/main`).then(({ body }) => body), "object"), "sha");
  stopOf(newest !== commit, `main is at ${String(newest)}, and this run has ${commit}. Start publish.yml again on main${input}.`);
};

const checkYes = (yes: string) => stopOf(!/^https:\/\/\S+$/u.test(yes), "The input yes has to be the link to the answer that allows this version.");

const accepted = async (files: string, version: string) => {
  const digest = sha256(await readFile(path.join(files, manifestName)));
  const manifest = await manifestIn(files, digest);
  stopOf(manifest.version !== version, `The packages have the version ${manifest.version}, and the input names ${version}.`);
  const packages = await packagesIn(files, manifest);
  const foreign = (await readdir(files)).filter((name) => name !== manifestName && !packages.some(({ file }) => file === name));
  stopOf(foreign.length > 0, `The manifest does not name ${foreign.join(", ")}.`);
  return { digest, manifest };
};

export type Inputs = { readonly run: string; readonly version: string; readonly text: string; readonly yes: string };
export type Accepted = { readonly digest: string; readonly manifest: Manifest };

export const admitNew = async (start: Start, { run, version, text, yes }: Inputs, files: string, notes: string): Promise<Accepted> => {
  const { get, commit, feed } = start;
  await checkStart(start, true, `Otherwise repeat the second start. If ${version} was stopped, ask for a new yes first.`);
  checkYes(yes);
  stopOf(!/^\d+$/u.test(run) || !isVersion(version), "The input run is the number of the first start, and version is x.y.z.");
  const { body: first } = await get(`repos/${repository}/actions/runs/${run}`);
  const expected = { path: publisher, event: "workflow_dispatch", head_branch: "main", head_sha: commit, status: "completed", conclusion: "success" };
  for (const [name, value] of Object.entries(expected)) stopOf(field(first, name) !== value, `The run ${run} has the ${name} ${String(field(first, name))}, and a first start of this commit has ${value}.`);
  const digest = sha256(await readFile(notes));
  stopOf(digest !== text, `The notes of the run ${run} have the SHA-256 ${digest}, and the input text names ${text}.`);
  const release = await accepted(files, version);
  stopOf(release.manifest.commit !== commit, `The packages come from ${release.manifest.commit}, and this run has ${commit}.`);
  const published = await publishedIn(get);
  stopOf(published.some((one) => one.version === version), `${version} is already released. Start publish.yml with offer: ${version}.`);
  const highest = [...published.map((one) => one.version), ...(feed === undefined ? [] : [feed.version])].find((other) => !isHigher(version, other));
  stopOf(highest !== undefined, `${version} is not higher than ${highest}, which is released.`);
  return release;
};

export const admitOffer = async (start: Start, version: string, yes: string, files: string): Promise<Accepted> => {
  const { get, feed, attempt } = start;
  await checkStart(start, attempt > 1, `Only if ${version} shall replace it, start publish.yml with offer: ${version}.`, ` with offer: ${version}`);
  stopOf(!isVersion(version), "The input offer is a version x.y.z.");
  const released = (await publishedIn(get)).find((one) => one.version === version);
  if (released === undefined) throw new Error(`${version} is not released.`);
  if (feed === undefined || isHigher(version, feed.version) || isStopped(released.body)) checkYes(yes);
  return accepted(files, version);
};

export const prepare = async (get: Get, version: string, stores: Stores, storesOf: StoresOf) => {
  const published = await publishedIn(get);
  const other = published.find((one) => !isHigher(version, one.version));
  stopOf(other !== undefined, `${version} is not higher than ${other?.version}, which is released.`);
  const problems = (await Promise.all(published.map(async (one) => problemsOf(stores, one.version, await storesOf(one.version))))).flat();
  stopOf(problems.length > 0, `${version} cannot open the data of a released version. ${problems.join(" ")}`);
};

const offeredIn = async (served: string): Promise<Feed | undefined> => {
  const trust = await trustIn(path.join(import.meta.dir, "..", "tuf"));
  return feedOf(treeReader(served), trust).catch((error: unknown) => {
    console.error(`::warning::The branch served has no readable feed: ${JSON.stringify(String(error))}`);
    return undefined;
  });
};

if (import.meta.main) {
  const [command, ...rest] = process.argv.slice(2);
  const [first, second, third] = rest;
  const input = (name: string) => process.env[name] ?? "";
  const { get } = client(input("GH_TOKEN"));
  const admit = async (served: string, accept: (start: Start) => Promise<Accepted>) => {
    const feed = await offeredIn(served);
    const { digest, manifest } = await accept({ get, commit: input("GITHUB_SHA"), actor: input("GITHUB_TRIGGERING_ACTOR"), feed, run: input("GITHUB_RUN_ID"), attempt: Number(input("GITHUB_RUN_ATTEMPT")) });
    console.log(`manifest=${digest}\nversion=${manifest.version}\ncommit=${manifest.commit}\nserved=${numberOf(feed)}`);
  };
  try {
    if (command === "prepare" && first !== undefined && rest.length === 1) await prepare(get, first, await storesHere(checkout), storesAt(checkout));
    else if (command === "new" && first !== undefined && second !== undefined && third !== undefined && rest.length === 3) {
      await admit(first, (start) => admitNew(start, { run: input("RUN"), version: input("VERSION"), text: input("TEXT"), yes: input("YES") }, second, third));
    } else if (command === "offer" && first !== undefined && second !== undefined && rest.length === 2) await admit(first, (start) => admitOffer(start, input("OFFER"), input("YES"), second));
    else {
      console.error("Usage: bun release/updates/admit.ts prepare <version>\n       bun release/updates/admit.ts new <served tree> <files> <notes>\n       bun release/updates/admit.ts offer <served tree> <files>");
      process.exitCode = 2;
    }
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
