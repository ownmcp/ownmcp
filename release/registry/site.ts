import { createPublicKey, verify } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { canonical, type Json, sha256 } from "../tuf/metadata.ts";

export const line = "1";
export const targetName = "recipes.json";
export const sizeLimit = 4_000_000;
export const freshnessDays = 14;
export const metadataLimit = 1_000_000;
const notFound = { name: "404.html", text: "Not found\n" } as const;

type Meta = Readonly<Record<string, { readonly version: number; readonly hashes?: { readonly sha256: string } } | undefined>>;
export type Metadata = {
  readonly signed: {
    readonly version: number;
    readonly expires: string;
    readonly meta?: Meta;
    readonly targets?: Readonly<Record<string, { readonly length: number; readonly hashes: { readonly sha256: string } } | undefined>>;
    readonly keys?: Readonly<Record<string, { readonly keyval: { readonly public: string } } | undefined>>;
    readonly roles?: Readonly<Record<string, { readonly keyids: readonly string[]; readonly threshold: number } | undefined>>;
  };
  readonly signatures: readonly { readonly keyid: string; readonly sig: string }[];
};

export type Document = { readonly text: string; readonly signed: Metadata["signed"] };
export type Root = Document & { readonly name: string };
export type Served = { readonly timestamp: Document; readonly snapshot: Document; readonly targets: Document };

const documentOf = (text: string): Document => ({ text, signed: (JSON.parse(text) as Metadata).signed });

const versionIn = ({ signed }: Document, name: string) => {
  const version = signed.meta?.[name]?.version;
  if (!Number.isSafeInteger(version)) throw new Error(`The metadata names no version of ${name}.`);
  return version;
};

const hashIn = ({ signed }: Document) => {
  const hash = signed.targets?.[targetName]?.hashes.sha256;
  if (hash === undefined || !/^[0-9a-f]{64}$/u.test(hash)) throw new Error(`The metadata names no hash of ${targetName}.`);
  return hash;
};

export type Reader = (name: string, limit: number) => Promise<Uint8Array | undefined>;

const servedBy = async (read: Reader): Promise<Served | undefined> => {
  const text = async (name: string) => {
    const bytes = await read(`metadata/${name}`, metadataLimit);
    return bytes === undefined ? undefined : documentOf(Buffer.from(bytes).toString("utf8"));
  };
  const present = async (name: string) => {
    const document = await text(name);
    if (document === undefined) throw new Error(`${name} is absent.`);
    return document;
  };
  const timestamp = await text("timestamp.json");
  if (timestamp === undefined) return undefined;
  const snapshot = await present(`${versionIn(timestamp, "snapshot.json")}.snapshot.json`);
  return { timestamp, snapshot, targets: await present(`${versionIn(snapshot, "targets.json")}.targets.json`) };
};

const fileReader =
  (tree: string): Reader =>
  (name) =>
    readFile(path.join(tree, line, name)).then(
      (bytes) => new Uint8Array(bytes),
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      },
    );

export class Unreachable extends Error {}

export const webReader =
  (address: string): Reader =>
  async (name, limit) => {
    const url = new URL(name, address);
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(30_000) }).catch((error: unknown) => {
      throw new Unreachable(`${url} gives no answer: ${String(error)}`);
    });
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Unreachable(`${url} answers ${response.status}.`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > limit) throw new Error(`${name} has ${bytes.byteLength} bytes, above the limit of ${limit} bytes.`);
    return bytes;
  };

export const servedIn = (tree: string) => servedBy(fileReader(tree));

export const ed25519Of = (hex: string) => createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(hex, "hex").toString("base64url") }, format: "jwk" });

export type OnlineRole = "targets" | "snapshot" | "timestamp";

const isSigned = ({ text }: Document, role: OnlineRole, { signed: { keys, roles } }: Document) => {
  const { signed, signatures } = JSON.parse(text) as Metadata;
  const [signature] = signatures;
  if (signature === undefined) return false;
  const { keyid, sig } = signature;
  const key = roles?.[role]?.keyids.includes(keyid) === true ? keys?.[keyid]?.keyval.public : undefined;
  if (key === undefined || text !== `${JSON.stringify({ signed, signatures: [{ keyid, sig }] }, null, 2)}\n`) return false;
  return verify(null, Buffer.from(canonical(signed as unknown as Json)), ed25519Of(key), Buffer.from(sig, "hex"));
};

const isLinked = ({ timestamp, snapshot, targets }: Served, root: Document) =>
  timestamp.signed.meta?.["snapshot.json"]?.hashes?.sha256 === sha256(snapshot.text) &&
  versionIn(timestamp, "snapshot.json") === snapshot.signed.version &&
  versionIn(snapshot, "targets.json") === targets.signed.version &&
  isSigned(timestamp, "timestamp", root) &&
  isSigned(snapshot, "snapshot", root) &&
  isSigned(targets, "targets", root);

export const isReadable = (served: Served, root: Document) => {
  try {
    return isLinked(served, root);
  } catch {
    return false;
  }
};

export const bodyOf = (text: string) => {
  try {
    return canonical((JSON.parse(text) as { readonly signed: Json }).signed);
  } catch {
    return undefined;
  }
};

const readBy = async (read: Reader, reviewed: readonly Root[]) => {
  const served = await servedBy(read);
  if (served === undefined) return undefined;
  const held = await Promise.all(reviewed.slice(1).map(async ({ name, text }) => bodyOf(Buffer.from((await read(`metadata/${name}`, metadataLimit)) ?? []).toString("utf8")) === bodyOf(text)));
  const root = reviewed.at(held.indexOf(false));
  if (root === undefined || !isReadable(served, root)) throw new Error("No reviewed root that it serves names the keys that signed it.");
  return { ...served, root };
};

const rootName = /^([1-9]\d*)\.root\.json$/u;

export const rootsIn = async (directory: string): Promise<readonly Root[]> => {
  const names = await readdir(directory);
  const roots = await Promise.all(
    names.flatMap((name) => {
      const version = Number(rootName.exec(name)?.[1]);
      return Number.isNaN(version) ? [] : [readFile(path.join(directory, name), "utf8").then((text) => ({ version, name, ...documentOf(text) }))];
    }),
  );
  const sorted = roots.toSorted((left, right) => left.version - right.version);
  sorted.forEach(({ version, name, signed }, index) => {
    if (version !== index + 1 || signed.version !== version) throw new Error(`${name} does not continue the roots before it.`);
  });
  return sorted;
};

const metadataIn = (tree: string) => path.join(tree, line, "metadata");

export const servedRoots = (tree: string) => rootsIn(metadataIn(tree));

export type Files = { readonly metadata: Readonly<Record<string, string>>; readonly recipes?: Uint8Array };

export const place = async (tree: string, { metadata, recipes }: Files) => {
  const targets = path.join(tree, line, "targets");
  await Promise.all([metadataIn(tree), targets].map((folder) => mkdir(folder, { recursive: true })));
  const objects: (readonly [string, Uint8Array])[] = [
    ...Object.entries(metadata).map(([name, text]) => [path.join(metadataIn(tree), name), new Uint8Array(Buffer.from(text))] as const),
    ...(recipes === undefined ? [] : [[path.join(targets, `${sha256(recipes)}.${targetName}`), recipes] as const]),
  ];
  for (const [file, bytes] of objects) {
    if (path.basename(file) === "timestamp.json") continue;
    const held = await readFile(file).catch(() => undefined);
    if (held !== undefined && !held.equals(bytes)) throw new Error(`${path.relative(tree, file)} is served with other bytes.`);
  }
  await Promise.all([...objects, [path.join(tree, notFound.name), new Uint8Array(Buffer.from(notFound.text))] as const].map(([file, bytes]) => writeFile(file, bytes)));
};

const filesIn = async (place: string) => {
  const entries = await readdir(place, { withFileTypes: true }).catch(() => []);
  return Promise.all(entries.filter((entry) => entry.isFile()).map(async ({ name }) => ({ name, bytes: await readFile(path.join(place, name)) })));
};

const recipesNamedBy = (name: string, bytes: Buffer, roots: readonly Document[]) => {
  const [, version, role] = /^([1-9]\d*)\.(targets|snapshot)\.json$/u.exec(name) ?? [];
  if (role !== "targets" && role !== "snapshot") return undefined;
  try {
    const document = documentOf(bytes.toString("utf8"));
    if (document.signed.version !== Number(version) || !roots.some((root) => isSigned(document, role, root))) return undefined;
    return role === "targets" ? [`${hashIn(document)}.${targetName}`] : [];
  } catch {
    return undefined;
  }
};

const objectsIn = async (tree: string, roots: readonly Document[]) => {
  const [metadata, targets] = await Promise.all([filesIn(metadataIn(tree)), filesIn(path.join(tree, line, "targets"))]);
  const documents = metadata.flatMap((file) => {
    const recipes = recipesNamedBy(file.name, file.bytes, roots);
    return recipes === undefined ? [] : [{ ...file, folder: "metadata", recipes }];
  });
  const named = new Set(documents.flatMap(({ recipes }) => recipes));
  return [...documents, ...targets.filter(({ name, bytes }) => named.has(name) && name === `${sha256(bytes)}.${targetName}`).map((file) => ({ ...file, folder: "targets" }))];
};

export const clean = async (tree: string, roots: readonly Document[]) => {
  const objects = await objectsIn(tree, roots);
  const names = await readdir(tree).catch(() => []);
  await Promise.all(names.filter((name) => name !== ".git").map((name) => rm(path.join(tree, name), { recursive: true, force: true })));
  for (const { folder, name, bytes } of objects) {
    await mkdir(path.join(tree, line, folder), { recursive: true });
    await writeFile(path.join(tree, line, folder, name), bytes);
  }
};

const isExact = async (tree: string, reviewed: readonly Root[]) => {
  const [top, entries, objects, metadata, page] = await Promise.all([
    readdir(tree, { withFileTypes: true }),
    readdir(path.join(tree, line), { withFileTypes: true, recursive: true }),
    objectsIn(tree, reviewed),
    filesIn(metadataIn(tree)),
    readFile(path.join(tree, notFound.name), "utf8"),
  ]);
  const roots = metadata.filter(({ name, bytes }) => reviewed.some((root) => root.name === name && root.text === bytes.toString("utf8")));
  const files = new Set(["metadata/timestamp.json", ...objects.map(({ folder, name }) => `${folder}/${name}`), ...roots.map(({ name }) => `metadata/${name}`)]);
  const isKnown = (entry: (typeof entries)[number]) => {
    const name = path.relative(path.join(tree, line), path.join(entry.parentPath, entry.name)).replaceAll(path.sep, "/");
    return entry.isDirectory() ? name === "metadata" || name === "targets" : entry.isFile() && files.has(name);
  };
  const outside = top.filter(({ name }) => name !== ".git" && name !== line && name !== notFound.name);
  return outside.length === 0 && top.some((entry) => entry.name === line && entry.isDirectory()) && page === notFound.text && entries.every(isKnown);
};

export const isWhole = async (tree: string, reviewed: readonly Root[]) => {
  try {
    const served = await readBy(fileReader(tree), reviewed);
    if (served === undefined || !(await isExact(tree, reviewed))) return false;
    return (await readdir(path.join(tree, line, "targets"))).includes(`${hashIn(served.targets)}.${targetName}`);
  } catch {
    return false;
  }
};

const isNews = async (tree: string, roots: string, recipes: string) => {
  const reviewed = await rootsIn(roots);
  if (!(await isWhole(tree, reviewed))) return true;
  const [served, held, bytes] = await Promise.all([servedIn(tree), servedRoots(tree), readFile(recipes)]);
  return served === undefined || hashIn(served.targets) !== sha256(bytes) || reviewed.length !== held.length;
};

type State = Served & { readonly root: Document };

const isOlder = (held: State, open: State) => {
  if (held.root.signed.version < open.root.signed.version) return true;
  if (!isReadable(open, held.root)) return false;
  const [snapshots, timestamps] = [held.snapshot.signed.version - open.snapshot.signed.version, held.timestamp.signed.version - open.timestamp.signed.version];
  return snapshots < 0 || (snapshots === 0 && timestamps < 0);
};

const stateOf = async (read: Reader, reviewed: readonly Root[]) => {
  try {
    const state = await readBy(read, reviewed);
    if (state === undefined) return "none";
    const hash = hashIn(state.targets);
    const recipes = await read(`targets/${hash}.${targetName}`, sizeLimit);
    if (recipes === undefined || sha256(recipes) !== hash) throw new Error(`${targetName} is not the signed one.`);
    return { ...state, recipes };
  } catch (error) {
    if (error instanceof Unreachable) throw error;
    console.error(`No reviewed root vouches for this state: ${JSON.stringify(String(error)).slice(0, 500)}`);
    return "unreadable";
  }
};

const newestOf = async (tree: string, address: string, roots: string) => {
  const reviewed = await rootsIn(roots);
  const [held, open] = await Promise.all([stateOf(fileReader(tree), reviewed), stateOf(webReader(address), reviewed)]);
  if (typeof held !== "string" && (typeof open === "string" || !isOlder(held, open))) return held;
  if (typeof open !== "string") return open;
  return held === "unreadable" ? held : open;
};

const newest = async (tree: string, address: string, roots: string, output: string | undefined) => {
  const state = await newestOf(tree, address, roots);
  const [base, recipes] = typeof state === "string" ? [state, state === "none" ? "" : state] : [sha256(state.targets.text), state.recipes];
  if (output !== undefined) await writeFile(output, recipes);
  console.log(`base=${base}`);
};

const publicState = (address: string, reviewed: readonly Root[]) =>
  readBy(webReader(address), reviewed).catch((error: unknown) => {
    if (error instanceof Unreachable) throw error;
    return undefined;
  });

const refusalOf = async (use: "renew" | "deploy", tree: string, address: string, roots: string) => {
  const reviewed = await rootsIn(roots);
  if (!(await isWhole(tree, reviewed))) return "The served tree is not one that a release signed.";
  const [held, open] = await Promise.all([readBy(fileReader(tree), reviewed), publicState(address, reviewed)]);
  if (held !== undefined && open !== undefined && isOlder(held, open)) return "The served tree is older than the state at the public address.";
  return use === "renew" && open === undefined ? "The public address serves no state that a reviewed root signed. A release repairs it." : undefined;
};

const acceptance = async (tree: string, address: string, roots: string, now: number) => {
  const reviewed = await rootsIn(roots);
  const [open, held] = await Promise.all([webReader(address), fileReader(tree)].map((read) => readBy(read, reviewed).catch(() => undefined)));
  const state = open ?? held;
  const absent = "The public address serves nothing that a reviewed root signed, so a new device gets no recipe now.";
  if (state === undefined) return `${absent} The branch served holds no signed state either. Start publish.yml by hand.`;
  const end = Math.min(...[state.root, state.snapshot, state.targets, state.timestamp].map(({ signed }) => Date.parse(signed.expires)));
  const [days, date] = [(end - now) / 86_400_000, new Date(end).toISOString()];
  const left = days > 0 ? `Devices accept the last signed state for ${days.toFixed(1)} more days, until ${date}.` : `Devices refuse the registry since ${date}.`;
  return open === undefined ? `${absent} ${left}` : left;
};

const ageOf = async (address: string, now: number) => {
  const served = await servedBy(webReader(address));
  if (served === undefined) throw new Error(`${address} serves no registry.`);
  return freshnessDays - (Date.parse(served.timestamp.signed.expires) - now) / 86_400_000;
};

if (import.meta.main) {
  const [command, first, second, third, fourth] = process.argv.slice(2);
  if (command === "newest" && first !== undefined && second !== undefined && third !== undefined) await newest(first, second, third, fourth);
  else if (command === "check" && (first === "renew" || first === "deploy") && second !== undefined && third !== undefined && fourth !== undefined) {
    const refusal = await refusalOf(first, second, third, fourth);
    if (refusal !== undefined) console.error(`::error::${refusal}`);
    process.exitCode = refusal === undefined ? 0 : 1;
  } else if (command === "news" && first !== undefined && second !== undefined && third !== undefined) console.log(`news=${await isNews(first, second, third)}`);
  else if (command === "left" && first !== undefined && second !== undefined && third !== undefined) console.log(await acceptance(first, second, third, Date.now()));
  else if (command === "age" && first !== undefined && second !== undefined) {
    const age = await ageOf(first, Date.now());
    console.log(`timestamp.json is ${age.toFixed(1)} days old.`);
    process.exitCode = age <= Number(second) ? 0 : 1;
  } else {
    console.error("Usage: bun release/registry/site.ts newest <served tree> <address that ends with /> <reviewed roots> [<output file for its recipes.json>]\n       bun release/registry/site.ts check <renew | deploy> <served tree> <address that ends with /> <reviewed roots>\n       bun release/registry/site.ts news <served tree> <reviewed roots> <recipes.json>\n       bun release/registry/site.ts left <served tree> <address that ends with /> <reviewed roots>\n       bun release/registry/site.ts age <address that ends with /> <most days>");
    process.exitCode = 2;
  }
}
