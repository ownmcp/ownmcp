import { createPrivateKey } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkOrder, documentOf, Unreachable, versionAt } from "../registry/site.ts";
import { sha256, type Signer, signerOf } from "../tuf/metadata.ts";
import { address } from "./addresses.ts";
import { feedOf, feedsFor, follow, timestampOf, treeReader, type Trust, trustIn } from "./feed.ts";
import { isHigher } from "./versions.ts";

const timestampFile = "metadata/timestamp.json";

const feedIn = async (served: string, trust: Trust) => {
  const feed = await feedOf(treeReader(served), trust);
  if (feed === undefined) throw new Error("The branch served holds no feed. Start publish.yml with offer: <last good version>.");
  return feed;
};

export const checkRefresh = async (served: string, from: string, trust: Trust) => {
  const { feed: { version }, open } = await feedsFor(served, from, trust).catch((error: unknown) => {
    throw error instanceof Unreachable ? new Error(`The public address gave no answer. ${error.message} Start refresh.yml again.`) : error;
  });
  if (open === undefined) throw new Error("The public address offers no feed that the apps accept. Start refresh.yml again. If this repeats, follow \"When the feed is red\" in release/README.md.");
  if (isHigher(version, open.version)) {
    throw new Error(`The branch served offers ${version}, and the public address offers ${open.version}. Only publish.yml brings a new version to the apps. Rerun the failed jobs of the run that signed ${version}. If ${version} was stopped, start publish.yml with offer: <last good version>.`);
  }
  return version;
};

type Renewal = { readonly served: string; readonly from: string; readonly trust: Trust; readonly key: Signer; readonly now: number };

export const renew = async ({ served, from, trust, key, now }: Renewal) => {
  const feed = await feedIn(served, trust);
  await checkRefresh(served, from, trust);
  const { version: root, roles } = feed.root.signed;
  if (roles?.timestamp?.keyids[0] !== key.keyid) throw new Error(`The root ${root} of the feed names another timestamp key than the environment app-refresh holds. Start publish.yml with offer: ${feed.version}.`);
  const version = versionAt(now);
  checkOrder({ ...feed, targets: feed.releases }, version);
  return timestampOf(feed.snapshot.text, version, key, now);
};

export const serve = async (served: string, file: string, trust: Trust): Promise<"news" | "served"> => {
  const [text, { snapshot, timestamp }] = await Promise.all([readFile(file, "utf8"), feedIn(served, trust)]);
  if (text === timestamp.text) return "served";
  const { signed } = documentOf(text);
  if (signed.meta?.["snapshot.json"]?.hashes?.sha256 !== sha256(snapshot.text) || signed.version <= timestamp.signed.version) {
    throw new Error("The branch served has changed since this run signed. Start refresh.yml again.");
  }
  const next = await mkdtemp(path.join(tmpdir(), "ownmcp-refresh-"));
  try {
    await cp(served, next, { recursive: true, filter: (source) => path.basename(source) !== ".git" });
    await writeFile(path.join(next, timestampFile), text);
    return await follow(served, next, trust);
  } finally {
    await rm(next, { recursive: true, force: true });
  }
};

if (import.meta.main) {
  const [command, served, file, ...rest] = process.argv.slice(2);
  const trust = () => trustIn(path.join(import.meta.dir, "..", "tuf"));
  try {
    if (command === "renew" && served !== undefined && file !== undefined && rest.length === 0) {
      const { UPDATES_TIMESTAMP_KEY: key } = process.env;
      if (key === undefined || key === "") throw new Error("UPDATES_TIMESTAMP_KEY is empty.");
      await writeFile(file, await renew({ served, from: address, trust: await trust(), key: signerOf(createPrivateKey(key)), now: Date.now() }));
    } else if (command === "serve" && served !== undefined && file !== undefined && rest.length === 0) {
      console.log(`feed=${await serve(served, file, await trust())}`);
    } else if (command === "check" && served !== undefined && file === undefined) {
      console.log(`The branch served offers ${await checkRefresh(served, address, await trust())}.`);
    } else {
      console.error("Usage: bun release/updates/refresh.ts renew <served tree> <new timestamp.json>\n       bun release/updates/refresh.ts serve <served tree> <new timestamp.json>\n       bun release/updates/refresh.ts check <served tree>");
      process.exitCode = 2;
    }
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
