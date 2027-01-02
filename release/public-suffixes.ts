import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { rulesOf } from "../apps/engine/src/bridge/shared-names.ts";

export const listPath = "apps/engine/src/bridge/public-suffix-list.ts";

const listFile = path.join(import.meta.dirname, "..", listPath);

const source = "https://publicsuffix.org/list/public_suffix_list.dat";

const fewestRules = 9_000;

const lastMarker = "// ===END PRIVATE DOMAINS===";

const moduleOf = (list: string) => {
  if (/[`\\\r]|\$\{/u.test(list)) throw new Error("The list has a character that ends or changes the string.");
  return `export const publicSuffixList = \`${list}\`;\n`;
};

export const listVersions = /\/\/ VERSION: \d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}_UTC/gu;

export const publishedAt = (list: string) => {
  const [, day, hour, minute, second] = /^\/\/ VERSION: (\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})_UTC$/mu.exec(list) ?? [];
  const millis = Date.parse(`${day}T${hour}:${minute}:${second}Z`);
  if (Number.isNaN(millis)) throw new Error("The list names no VERSION.");
  return millis;
};

export const updateList = async (file = listFile, from = source) => {
  const response = await fetch(from, { redirect: "error", signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${from} answered with ${response.status}.`);
  const list = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await response.arrayBuffer());
  const published = publishedAt(list);
  if (!list.split("\n").includes(lastMarker)) throw new Error("The list has no end.");
  const count = rulesOf(list).length;
  if (count < fewestRules) throw new Error(`The list has ${count} rules, and ${fewestRules} are the fewest.`);
  if (published < publishedAt(await readFile(file, "utf8"))) throw new Error("The list is older than the file.");
  await writeFile(file, moduleOf(list));
  return { count, published: new Date(published).toISOString() };
};

if (import.meta.main) {
  const { count, published } = await updateList();
  console.log(`The Public Suffix List of ${published} has ${count} rules.`);
}
