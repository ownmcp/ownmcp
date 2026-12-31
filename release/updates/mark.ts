import path from "node:path";
import { client, type Get, type Post } from "../../scripts/github.ts";
import { repository } from "./addresses.ts";
import { feedOf, treeReader, trustIn } from "./feed.ts";
import { isHigher, publishedIn, withoutWarning } from "./versions.ts";

export const markedBody = (body: string, version: string, offered: string) => {
  const own = withoutWarning(body);
  if (version === offered) return own;
  if (!isHigher(version, offered)) return body;
  return `> [!WARNING]\n> Do not install OwnMCP ${version}. Install [OwnMCP ${offered}](https://github.com/${repository}/releases/tag/v${offered}).\n\n${own}`;
};

export const mark = async ({ get, patch }: { readonly get: Get; readonly patch: Post }, offered: string, served: string | undefined) => {
  if (served !== offered) throw new Error(`The branch served offers ${served ?? "no version"}, and this run offered ${offered}. Follow the row mark in release/README.md.`);
  const published = await publishedIn(get);
  const latest = published.find(({ version }) => version === offered);
  if (latest === undefined) throw new Error(`${offered} is not released.`);
  await patch(`repos/${repository}/releases/${latest.id}`, { make_latest: "true" });
  for (const { id, version, body } of published) {
    const wanted = markedBody(body, version, offered);
    if (wanted !== body) await patch(`repos/${repository}/releases/${id}`, { body: wanted });
  }
};

if (import.meta.main) {
  const [offered, served, ...rest] = process.argv.slice(2);
  if (offered === undefined || served === undefined || rest.length > 0) {
    console.error("Usage: bun release/updates/mark.ts <offered version> <served tree>");
    process.exit(2);
  }
  const feed = await feedOf(treeReader(served), await trustIn(path.join(import.meta.dir, "..", "tuf")));
  await mark(client(process.env.GH_TOKEN ?? ""), offered, feed?.version);
}
