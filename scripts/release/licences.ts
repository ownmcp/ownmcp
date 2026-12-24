import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { engineInputs } from "../../apps/engine/build.ts";
import { interfaceInputs } from "../../apps/desktop/inputs.ts";
import { isTarget, rustTargets, type Target, version } from "../../apps/engine/src/version.ts";
import icuManifest from "../../packages/icu/source-manifest.json" with { type: "json" };
import sqlcipherManifest from "../../packages/sqlcipher/source-manifest.json" with { type: "json" };
import { channelOf } from "../rust-toolchain.ts";
import { bundledPackages, type Collection, cratePart, crates, installCargoAbout, lines, linkedCrates, type Named, npmPart, type Part, refused, root, run, textsIn, tripleOf } from "./licence-parts.ts";
import { copyProblems, type Pins, sourceCopies, switchedOffUntilTheOwnerSaysYes } from "./licence-source-copies.ts";
import { pinned as nsis } from "./nsis.ts";

const desktop = path.join(root, "apps", "desktop");
const shell = path.join(desktop, "src-tauri", "Cargo.toml");
const features = "custom-protocol";

const read = (...file: readonly string[]) => lines(readFileSync(path.join(root, ...file), "utf8"));

const collection = (name: string): Collection => JSON.parse(readFileSync(path.join(import.meta.dir, "licences", `${name}.json`), "utf8"));

const partsOf = ({ parts, texts }: Collection): readonly Part[] => parts.map((part) => ({ ...part, texts: part.texts.map((key) => texts[key] ?? "") }));

export const bunPins = ({ pins }: Collection): Pins => ({ bun: pins["bun"] ?? "", commit: pins["commit"] ?? "", webkit: pins["webkit"] ?? "", tinycc: pins["tinycc"] ?? "" });

const blessing = (source: string) => {
  const found = /The author disclaims copyright to this source code\.[\s\S]*?never taking more than you give\./u.exec(source)?.[0];
  return found === undefined ? [] : [found.replaceAll(/\n\*\* ?/gu, "\n")];
};

const vendored = (): readonly Part[] => {
  const sqlcipher = path.join(root, "packages", "sqlcipher", "vendor");
  return [
    { name: "SQLCipher", version: sqlcipherManifest.sqlcipher.version, licence: "BSD-3-Clause", source: `https://github.com/sqlcipher/sqlcipher/tree/${sqlcipherManifest.sqlcipher.commit}`, texts: textsIn(path.join(sqlcipher, "sqlcipher")) },
    { name: "SQLite", version: sqlcipherManifest.sqlcipher.sqlite, licence: "blessing", source: "https://www.sqlite.org/copyright.html", texts: blessing(read("packages", "sqlcipher", "vendor", "sqlcipher", "sqlite3.c")) },
    { name: "LibTomCrypt", version: sqlcipherManifest.libtomcrypt.version, licence: "LicenseRef-Public-Domain OR WTFPL", source: `https://github.com/libtom/libtomcrypt/tree/${sqlcipherManifest.libtomcrypt.commit}`, texts: textsIn(path.join(sqlcipher, "libtomcrypt")) },
    { name: "node-api-headers", version: sqlcipherManifest.nodeApiHeaders.version, licence: "MIT", source: `https://www.npmjs.com/package/node-api-headers/v/${sqlcipherManifest.nodeApiHeaders.version}`, texts: textsIn(path.join(sqlcipher, "node-api-headers")) },
    { name: "Geist", version: "5", licence: "OFL-1.1", source: "https://github.com/vercel/geist-font", texts: [read("apps", "desktop", "src", "effect", "fonts", "OFL.txt")] },
    { name: "shadcn/ui", version: "2026", licence: "MIT", source: "https://github.com/shadcn-ui/ui", texts: textsIn(path.join(desktop, "src", "effect", "ui")) },
  ];
};

const covers: Readonly<Record<string, readonly string[]>> = {
  "packages/sqlcipher/source-manifest.json": ["SQLCipher", "SQLite", "LibTomCrypt", "node-api-headers"],
  "packages/sqlcipher/vendor/sqlcipher/": ["SQLCipher", "SQLite"],
  "packages/sqlcipher/vendor/libtomcrypt/": ["LibTomCrypt"],
  "packages/sqlcipher/vendor/node-api-headers/": ["node-api-headers"],
  "packages/icu/source-manifest.json": ["ICU"],
  "packages/icu/upstream/": ["ICU"],
  "apps/desktop/src/effect/fonts/": ["Geist"],
  "apps/desktop/src/effect/ui/": ["shadcn/ui", "Lucide"],
  "packages/actions/logos/NOTICE.md": ["Lucide", "Boxicons Brands"],
  "packages/actions/logos/assistant.svg": ["Lucide"],
  "packages/actions/logos/claude-code.svg": ["Simple Icons"],
  "packages/actions/logos/claude.svg": ["Simple Icons"],
  "packages/actions/logos/grok.svg": ["Boxicons Brands"],
  "packages/actions/logos/openai.svg": ["Remix Icon"],
};

const ownLicence = /^(?:apps|packages)\/[^/]+\/LICENSE$/u;

const fromOthers = /\/vendor\/[^/]+\/|\/source-manifest\.json$|\/logos\/|\.(?:woff2?|ttf|otf)$|\/(?:LICEN[CS]E|COPYING|NOTICE|OFL)[^/]*$/iu;

export const vendoredProblems = (files: readonly string[], parts: readonly Pick<Part, "name">[]): readonly string[] => {
  const names = new Set(parts.map(({ name }) => name));
  const found = files.filter((file) => /^(?:apps|packages)\//u.test(file) && fromOthers.test(file) && !ownLicence.test(file));
  const unknown = found.filter((file) => !Object.keys(covers).some((prefix) => file.startsWith(prefix)));
  const listed = Object.entries(covers).flatMap(([prefix, wanted]) => (found.some((file) => file.startsWith(prefix)) ? wanted : []));
  return [
    ...unknown.map((file) => `${file} comes from others, and no part of licences.txt covers it.`),
    ...[...new Set(listed)].filter((name) => !names.has(name)).map((name) => `${name} is in the repository, and licences.txt has no part with this name.`),
  ];
};

const titleOf = ({ name, version: of, within }: Part) => (within === undefined ? `${name} ${of}` : `${name} ${of} (in ${within})`);

export const partProblems = (parts: readonly Part[]): readonly string[] =>
  parts.flatMap((part) => [
    ...(part.texts.length > 0 && part.texts.every((text) => text.trim() !== "") ? [] : [`${titleOf(part)} has no licence text.`]),
    ...refused(part.licence).map((licence) => `${titleOf(part)} is under ${licence}, which is not on the list of allowed licences.`),
  ]);

const lgpl = {
  webkit: { name: "JavaScriptCore, WTF and bmalloc of WebKit", text: /GNU LIBRARY GENERAL PUBLIC LICENSE\s+Version 2, June 1991/u },
  tinycc: { name: "TinyCC", text: /GNU LESSER GENERAL PUBLIC LICENSE\s+Version 2\.1, February 1999/u },
} as const;

export const lgplProblems = (parts: readonly Part[]): readonly string[] =>
  Object.values(lgpl).flatMap(({ name, text }) => (parts.some((part) => part.name === name && part.texts.some((found) => text.test(found))) ? [] : [`${name} is part of the engine, and licences.txt lacks the text of its LGPL.`]));

const rule = "=".repeat(20);

const byName = (left: Part, right: Part) => (left.within ?? "").localeCompare(right.within ?? "", "en") || left.name.localeCompare(right.name, "en") || left.version.localeCompare(right.version, "en");

export const render = (target: Target, pins: Pins, parts: readonly Part[]) => {
  const numbers = new Map<string, number>();
  const rows = parts.toSorted(byName).map((part) => {
    const found = part.texts.map((text) => {
      const known = numbers.get(text) ?? numbers.size + 1;
      numbers.set(text, known);
      return known;
    });
    return { part, line: [titleOf(part), part.licence, part.source, `texts ${found.join(", ")}`].join(" | ") };
  });
  const numbersOf = (pattern: RegExp, name: string) => rows.flatMap(({ part }) => (part.name === name ? part.texts.filter((text) => pattern.test(text)).map((text) => numbers.get(text)) : [])).join(", ");
  return [
    `Licences of the software of others in OwnMCP ${version} for ${target}`,
    "",
    `OwnMCP uses JavaScriptCore, WTF and bmalloc of WebKit. The GNU Library General Public License, version 2, covers these libraries and their use (text ${numbersOf(lgpl.webkit.text, lgpl.webkit.name)}).`,
    `OwnMCP uses TinyCC. The GNU Lesser General Public License, version 2.1, covers this library and its use (text ${numbersOf(lgpl.tinycc.text, lgpl.tinycc.name)}).`,
    `Both are part of Bun ${pins.bun}, which is part of the engine of OwnMCP.`,
    ...(switchedOffUntilTheOwnerSaysYes ? [] : ["", sourceCopies(pins)]),
    "",
    "How to build the engine with a changed Bun",
    `1. Build Bun ${pins.bun} with your change. Its source is commit ${pins.commit}, with WebKit ${pins.webkit} and TinyCC ${pins.tinycc}. The file LICENSE.md of Bun lists the steps (text ${numbersOf(/^Bun itself is MIT-licensed/u, "Bun")}).`,
    `2. Get the source of OwnMCP ${version} from https://github.com/ownmcp/ownmcp`,
    "3. In that folder, run your Bun twice: <your bun> install --frozen-lockfile, then <your bun> apps/engine/build.ts",
    `4. Put the new file apps/engine/dist/ownmcp-engine${target === "windows-x86_64" ? ".exe" : ""} in place of the installed one.`,
    "",
    "Each line below names a part, its licence, where its source is, and the numbers of its licence texts. The texts follow the list.",
    "Parts under MPL-2.0 are unchanged. Their source is at the address in their line.",
    "",
    `${rule} Parts ${rule}`,
    ...rows.map(({ line }) => line),
    ...[...numbers].flatMap(([text, number]) => ["", `${rule} Text ${number} ${rule}`, text]),
    "",
  ].join("\n");
};

const row = /^(.+) \| ([^|]+) \| (\S+) \| texts ([\d, ]*)$/u;

const title = /^(.+?) (\S+)(?: \(in (.+)\))?$/u;

export const parse = (file: string): readonly Part[] => {
  const [head = "", ...bodies] = file.replaceAll("\r\n", "\n").split(new RegExp(`^${rule} Text (\\d+) ${rule}$`, "mu"));
  const texts = new Map(bodies.flatMap((body, index) => (index % 2 === 0 ? [[body, lines(bodies[index + 1] ?? "")] as const] : [])));
  return (head.split(`${rule} Parts ${rule}\n`)[1] ?? "").split("\n").flatMap((line) => {
    const [, named = "", licence = "", source = "", numbers = ""] = row.exec(line) ?? [];
    const [, name = "", of = "", within] = title.exec(named) ?? [];
    if (line === "") return [];
    if (name === "") return [{ name: line, version: "", licence: "", source: "", texts: [] }];
    return [{ name, version: of, licence, source, texts: numbers.split(", ").flatMap((number) => (number === "" ? [] : [texts.get(number) ?? ""])), ...(within === undefined ? {} : { within }) }];
  });
};

export const absentProblems = (parts: readonly Part[], expected: readonly Named[]): readonly string[] => {
  const listed = new Set(parts.filter(({ within }) => within === undefined).map(({ name, version: of }) => `${name} ${of}`));
  return expected.filter(({ name, version: of }) => !listed.has(`${name} ${of}`)).map(({ name, version: of }) => `${name} ${of} is in the package, and licences.txt does not list it.`);
};

export type Versions = Readonly<Record<string, string | undefined>>;

export const engineProblems = (pins: Pins, versions: Versions): readonly string[] =>
  (["bun", "webkit", "tinycc"] as const).flatMap((key) => (versions[key] === pins[key] ? [] : [`The engine holds ${key} ${versions[key] ?? "without a version"}, and the licence texts are those of ${pins[key]}. Run bun scripts/release/licence-collect.ts <work directory> bun.`]));

const pinProblems = async (): Promise<readonly string[]> => {
  const channel = channelOf(await Bun.file(path.join(desktop, "rust-toolchain.toml")).text());
  const cli = /"@tauri-apps\/cli@([^"]+)"/u.exec(await Bun.file(path.join(root, "bun.lock")).text())?.[1];
  const webview = /name = "webview2-com-sys"\r?\nversion = "([^"]+)"/u.exec(await Bun.file(path.join(desktop, "Cargo.lock")).text())?.[1];
  const wanted = [
    ["rust", "rust", channel],
    ["others", "icu", icuManifest.icu.version],
    ["others", "nsis", nsis.version],
    ["others", "tauri", cli],
    ["others", "webview", webview],
  ] as const;
  return wanted.flatMap(([name, key, actual]) => {
    const pin = collection(name).pins[key];
    return pin === actual ? [] : [`The repository uses ${key} ${actual ?? "without a version"}, and the licence texts are those of ${pin ?? "no version"}. Run bun scripts/release/licence-collect.ts <work directory> ${name}.`];
  });
};

const bundled = () => [...new Set([...bundledPackages(engineInputs(), root), ...bundledPackages(interfaceInputs(), desktop)])];

const written = new Set(["node_modules", "target", "dist", "dist-gate", "build", "gen"]);

const filesIn = (directory: string): readonly string[] =>
  readdirSync(path.join(root, directory), { withFileTypes: true }).flatMap((entry) => {
    const file = `${directory}/${entry.name}`;
    if (!entry.isDirectory()) return [file];
    return written.has(entry.name) ? [] : filesIn(file);
  });

const sources = () => ["apps", "packages"].flatMap(filesIn);

export const collect = async (target: Target, work: string): Promise<readonly Part[]> => {
  mkdirSync(work, { recursive: true });
  const found = await crates({ manifest: shell, triple: tripleOf(target), work, tool: await installCargoAbout(work), features });
  const repositoryTexts = new Map(partsOf(collection("crates")).map((part) => [part.name, part.texts] as const));
  const prebuilt = [collection("bun"), collection("rust"), collection("others")].flatMap(partsOf).filter(({ only }) => only === undefined || only.includes(target));
  const unique = new Map([...found.filter(({ published }) => published).map((crate) => cratePart(crate, repositoryTexts.get(crate.name))), ...bundled().map(npmPart), ...vendored(), ...prebuilt].map((part) => [`${titleOf(part)} ${part.source}`, part]));
  return [...unique.values()];
};

export const cratesNamedIn = (binary: string): readonly Named[] =>
  [...binary.matchAll(/registry[\\/]src[\\/][^\\/]+[\\/]([A-Za-z0-9_-]+?)-(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.+-]+)?)[\\/]/gu)].map(([, name = "", of = ""]) => ({ name, version: of }));

const versionsOf = async (engine: string): Promise<Versions> => JSON.parse(await run([engine, "-p", "JSON.stringify(process.versions)"], root, { BUN_BE_BUN: "1" }));

const refuse = (problems: readonly string[]) => {
  if (problems.length > 0) throw new Error([...new Set(problems)].join("\n"));
};

export const write = async (file: string, target: Target) => {
  const pins = bunPins(collection("bun"));
  refuse([...(await pinProblems()), ...engineProblems(pins, process.versions)]);
  const parts = await collect(target, path.join(desktop, "target", "ownmcp-licences"));
  refuse([...partProblems(parts), ...lgplProblems(parts), ...vendoredProblems(sources(), parts)]);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, render(target, pins, parts));
  return parts;
};

export type Installed = { readonly licences: string; readonly shell: string; readonly engine: string };

export const installedProblems = async (installed: Installed, target: Target) => {
  const text = readFileSync(installed.licences, "utf8");
  const named = cratesNamedIn(readFileSync(installed.shell, "latin1"));
  const parts = parse(text);
  const pins = bunPins(collection("bun"));
  return {
    parts,
    problems: [
      ...(text.startsWith(`Licences of the software of others in OwnMCP ${version} for ${target}\n`) ? [] : [`licences.txt does not start with OwnMCP ${version} for ${target}.`]),
      ...partProblems(parts),
      ...lgplProblems(parts),
      ...(named.length > 0 ? [] : [`${installed.shell} names no crate.`]),
      ...absentProblems(parts, [...named, ...(await linkedCrates({ manifest: shell, triple: tripleOf(target), features })), ...bundled().map(npmPart), { name: "Bun", version: pins.bun }]),
      ...vendoredProblems(sources(), parts),
      ...engineProblems(pins, await versionsOf(installed.engine)),
      ...(switchedOffUntilTheOwnerSaysYes ? [] : await copyProblems(pins)),
    ],
  };
};

if (import.meta.main) {
  const [file, target = rustTargets[process.env.TAURI_ENV_TARGET_TRIPLE ?? ""] ?? ""] = process.argv.slice(2);
  try {
    if (file === undefined) throw new Error("Usage: bun scripts/release/licences.ts <licences.txt> [target]");
    if (!isTarget(target)) throw new Error(`${JSON.stringify(target)} is no release target.`);
    const parts = await write(path.resolve(file), target);
    console.log(`${file}: licences of ${parts.length} parts of OwnMCP ${version} for ${target}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
