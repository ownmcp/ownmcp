import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { rustTargets, type Target } from "../../apps/engine/src/version.ts";

export type Part = {
  readonly name: string;
  readonly version: string;
  readonly licence: string;
  readonly source: string;
  readonly texts: readonly string[];
  readonly within?: string;
  readonly only?: readonly Target[];
};

export type Collection = {
  readonly pins: Readonly<Record<string, string>>;
  readonly parts: readonly Part[];
  readonly texts: Readonly<Record<string, string>>;
};

export const root = path.join(import.meta.dir, "..", "..");

export const allowed = [
  "MIT",
  "Apache-2.0",
  "Apache-2.0 WITH LLVM-exception",
  "ISC",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "Zlib",
  "Unicode-3.0",
  "CC0-1.0",
  "blessing",
  "OFL-1.1",
  "IJG",
  "OpenSSL",
  "bzip2-1.0.6",
  "Artistic-2.0",
  "MPL-2.0",
  "CPL-1.0",
  "LGPL-2.0-or-later",
  "LGPL-2.1-or-later",
  "GPL-2.0-or-later WITH GCC-exception-2.0",
  "LicenseRef-Public-Domain",
] as const;

const tokens = (expression: string) => expression.replaceAll("/", " OR ").match(/\(|\)|[^\s()]+/gu) ?? [];

export const refused = (expression: string, permitted: readonly string[] = allowed): readonly string[] => {
  const rest = tokens(expression);
  let malformed = false;
  const either = (): readonly string[] => {
    const choices = [both()];
    while (rest[0] === "OR") {
      rest.shift();
      choices.push(both());
    }
    return choices.some((choice) => choice.length === 0) ? [] : choices.flat();
  };
  const both = (): readonly string[] => {
    const terms = [...one()];
    while (rest[0] === "AND") {
      rest.shift();
      terms.push(...one());
    }
    return terms;
  };
  const one = (): readonly string[] => {
    const token = rest.shift();
    if (token === "(") {
      const inner = either();
      if (rest.shift() !== ")") malformed = true;
      return inner;
    }
    if (token === undefined || token === ")" || token === "OR" || token === "AND") {
      malformed = true;
      return [];
    }
    const id = rest[0] === "WITH" ? [token, ...rest.splice(0, 2)].join(" ") : token;
    return permitted.includes(id) ? [] : [id];
  };
  const found = either();
  return malformed || rest.length > 0 ? [expression || "no licence"] : found;
};

const licenceFile = /^(?:licen[cs]es?|copying|copyright|notice|unlicense|patents)(?:[-._].*)?$/iu;

export const lines = (text: string) => text.replaceAll("\r\n", "\n").replace(/^\n+|\s+$/gu, "");

export const textsIn = (directory: string): readonly string[] =>
  readdirSync(directory, { withFileTypes: true })
    .filter((entry) => licenceFile.test(entry.name) && !entry.name.endsWith(".spdx"))
    .toSorted((left, right) => (left.name < right.name ? -1 : 1))
    .flatMap((entry) => {
      const file = path.join(directory, entry.name);
      if (entry.isFile()) return [lines(readFileSync(file, "utf8"))];
      return entry.isDirectory() ? readdirSync(file).toSorted().map((name) => lines(readFileSync(path.join(file, name), "utf8"))) : [];
    });

type Manifest = { readonly name: string; readonly version: string; readonly license?: string };

export const npmPart = (directory: string): Part => {
  const manifest: Manifest = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8"));
  return {
    name: manifest.name,
    version: manifest.version,
    licence: manifest.license ?? "",
    source: `https://www.npmjs.com/package/${manifest.name}/v/${manifest.version}`,
    texts: textsIn(directory),
  };
};

const packageDirectory = /^(.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+)[\\/]/u;

const styleImport = /@import\s+"([^"]+)"/gu;

const resolved = (name: string, from: string) => path.dirname(Bun.resolveSync(`${name}/package.json`, from));

const imported = (file: string): readonly string[] =>
  [...readFileSync(file, "utf8").matchAll(styleImport)].flatMap(([, specifier = ""]) => {
    if (!specifier.startsWith(".")) return [resolved(specifier, path.dirname(file))];
    return imported(path.resolve(path.dirname(file), specifier));
  });

export const bundledPackages = (inputs: readonly string[], from: string): readonly string[] => {
  const directories = inputs.flatMap((input) => {
    if (input.startsWith("\0")) {
      const [tool = ""] = input.slice(1).split("/");
      return [tool === "rolldown" ? resolved(tool, resolved("vite", from)) : resolved(tool, from)];
    }
    const file = path.resolve(from, input.replace(/\?.*$/u, ""));
    const directory = packageDirectory.exec(file)?.[1];
    if (directory !== undefined) return [directory];
    return file.endsWith(".css") ? imported(file) : [];
  });
  return [...new Set(directories)].toSorted();
};

export const cargoAbout = {
  version: "0.9.3",
  url: "https://github.com/EmbarkStudios/cargo-about/releases/download",
  hosts: {
    "darwin-arm64": { triple: "aarch64-apple-darwin", sha256: "45520df8680978a6e7c4023ace0e3f311c73efc208cd68e5a7f4ed4822fa0349" },
    "win32-x64": { triple: "x86_64-pc-windows-msvc", sha256: "9e2942533ef1c592c4a70bdb384cae1550a3f5fc9ae40379b6662e3d2f16fe02" },
    "linux-x64": { triple: "x86_64-unknown-linux-musl", sha256: "3ad1e94ea1e63d69d1961f4fb15ccbbe9575d906111f96d2cb4dce6df48f71b4" },
  } as Readonly<Record<string, { readonly triple: string; readonly sha256: string }>>,
} as const;

export const run = async (command: readonly string[], cwd: string, env: Readonly<Record<string, string>> = {}) => {
  const child = Bun.spawn([...command], { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
  if (code !== 0) throw new Error(`${command.join(" ")} exited with ${code}: ${stderr.trim()}`);
  return stdout;
};

export const installCargoAbout = async (parent: string) => {
  const host = cargoAbout.hosts[`${process.platform}-${process.arch}`];
  if (host === undefined) throw new Error(`cargo-about ${cargoAbout.version} is not pinned for ${process.platform}-${process.arch}.`);
  const name = `cargo-about-${cargoAbout.version}-${host.triple}`;
  const tool = path.join(parent, name, process.platform === "win32" ? "cargo-about.exe" : "cargo-about");
  if (existsSync(tool)) return tool;
  const url = `${cargoAbout.url}/${cargoAbout.version}/${name}.tar.gz`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}.`);
  const archive = new Uint8Array(await response.arrayBuffer());
  const digest = new Bun.CryptoHasher("sha256").update(archive).digest("hex");
  if (digest !== host.sha256) throw new Error(`${url} has SHA-256 ${digest}, and this file pins ${host.sha256}.`);
  mkdirSync(parent, { recursive: true });
  writeFileSync(path.join(parent, `${name}.tar`), Bun.gunzipSync(archive));
  await run(["tar", "-xf", `${name}.tar`], parent);
  return tool;
};

export type Crate = { readonly name: string; readonly version: string; readonly licence: string; readonly published: boolean; readonly repository: string | undefined; readonly directory: string; readonly inner: readonly string[] };

type About = {
  readonly crates: readonly { readonly license: string; readonly package: { readonly id: string; readonly name: string; readonly version: string; readonly source: string | null; readonly repository: string | null; readonly manifest_path: string } }[];
  readonly licenses: readonly { readonly text: string; readonly source_path: string | null; readonly used_by: readonly { readonly crate: { readonly id: string } }[] }[];
};

export type Shell = { readonly manifest: string; readonly triple: string; readonly work: string; readonly tool: string; readonly features?: string; readonly unlicensedMembers?: boolean; readonly accepted?: readonly string[]; readonly env?: Readonly<Record<string, string>> };

export type Named = Pick<Part, "name" | "version">;

export const linkedCrates = async ({ manifest, triple, features, env = {} }: Omit<Shell, "work" | "tool">): Promise<readonly Named[]> => {
  const tree = await run(["cargo", "tree", "--locked", "--manifest-path", manifest, "--target", triple, ...(features === undefined ? [] : ["--features", features]), "--edges", "normal,no-proc-macro", "--prefix", "none", "--format", "{p}"], path.dirname(manifest), env);
  return tree.split("\n").flatMap((line) => {
    const [, name = "", version = "", local] = /^(\S+) v(\S+)( \((?!\*).*)?/u.exec(line.trim()) ?? [];
    return name === "" || local !== undefined ? [] : [{ name, version }];
  });
};

export const crates = async ({ manifest, triple, work, tool, features, unlicensedMembers = false, accepted = [], env = {} }: Shell): Promise<readonly Crate[]> => {
  const cwd = path.dirname(manifest);
  const config = path.join(work, "about.toml");
  const output = path.join(work, `about-${triple}.json`);
  writeFileSync(config, `accepted = ${JSON.stringify([...allowed.filter((id) => !id.startsWith("LicenseRef-")), ...accepted])}\nignore-dev-dependencies = true\nignore-build-dependencies = true\nprivate = { ignore = true }\n`);
  await run(["cargo", "fetch", "--locked", "--manifest-path", manifest], cwd, env);
  await run([tool, "generate", "--frozen", ...(unlicensedMembers ? [] : ["--fail"]), "--manifest-path", manifest, "--target", triple, ...(features === undefined ? [] : ["--features", features]), "--config", config, "--format", "json", "--output-file", output], cwd, env);
  const about: About = JSON.parse(readFileSync(output, "utf8"));
  const linked = new Set((await linkedCrates({ manifest, triple, env, ...(features === undefined ? {} : { features }) })).map(({ name, version }) => `${name} ${version}`));
  return about.crates.filter(({ package: { name, version, source } }) => source === null || linked.has(`${name} ${version}`)).map(({ license, package: found }) => ({
    name: found.name,
    version: found.version,
    licence: license,
    published: found.source !== null,
    repository: found.repository ?? undefined,
    directory: path.dirname(found.manifest_path),
    inner: about.licenses.filter(({ source_path: file, used_by: users }) => file !== null && users.some(({ crate }) => crate.id === found.id)).map(({ text }) => lines(text)),
  }));
};

export const cratePart = (crate: Crate, repositoryTexts: readonly string[] = []): Part => {
  const own = textsIn(crate.directory);
  return {
    name: crate.name,
    version: crate.version,
    licence: crate.licence,
    source: `https://static.crates.io/crates/${crate.name}/${crate.name}-${crate.version}.crate`,
    texts: [...new Set([...(own.length === 0 ? repositoryTexts : own), ...crate.inner])],
  };
};

export const tripleOf = (target: Target) => Object.entries(rustTargets).find(([, known]) => known === target)?.[0] ?? "";
