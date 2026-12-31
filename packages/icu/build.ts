import { createHash } from "node:crypto";
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync, inflateRawSync } from "node:zlib";
import { download } from "./download.ts";
import { libraryName, pinned } from "./index.ts";
import type manifestShape from "./source-manifest.json";

export type Manifest = typeof manifestShape;

export interface Mismatch {
  readonly file: string;
  readonly reason: "missing" | "unlisted" | "digest" | "irregular";
}

export interface BuildRecord {
  readonly target: string;
  readonly sha256: string;
  readonly data: string;
  readonly manifest: string;
  readonly compiler: string;
  readonly compilerPath: string;
  readonly exports: ReadonlyArray<string>;
  readonly libraries: ReadonlyArray<string>;
}

export const packageRoot = import.meta.dir;
export const target = `${process.platform}-${process.arch}`;
export const outputDirectory = (root = packageRoot) => path.join(root, "build", target);
export const libraryFile = (root = packageRoot) => path.join(outputDirectory(root), libraryName());
export const assetDirectory = (root = packageRoot) => path.join(root, "build", "assets");
export const dataFile = (root = packageRoot) => path.join(assetDirectory(root), pinned.dataName);
export const exportedSymbols = ["ownmcp_icu_graphemes", "ownmcp_icu_init", "ownmcp_icu_nfc", "ownmcp_icu_versions"] as const;
const forbiddenLibrary = /icu|stdc\+\+|msvcp|vcruntime|ucrtbase|api-ms-win-crt|libgcc/iu;
const recordFile = (directory: string) => path.join(directory, "build-record.json");
const manifestFile = (root: string) => path.join(root, "source-manifest.json");
const sourceDirectories = ["native", "upstream", "vendor"];

const lines = (text: string) => text.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line !== "");
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const md5 = (bytes: Uint8Array) => createHash("md5").update(bytes).digest("hex");
const digestFile = async (file: string) => sha256(await readFile(file));

export const readManifest = async (root = packageRoot): Promise<Manifest> => JSON.parse(await readFile(manifestFile(root), "utf8"));
export const manifestDigest = (root = packageRoot) => digestFile(manifestFile(root));

const listSources = async (root: string) => {
  const entries = (
    await Promise.all(sourceDirectories.map(async (directory) => readdir(path.join(root, directory), { recursive: true, withFileTypes: true }).catch(() => [])))
  )
    .flat()
    .map((entry) => ({ file: path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"), regular: entry.isFile(), directory: entry.isDirectory() }));
  return {
    present: entries.flatMap(({ file, regular }) => (regular ? [file] : [])).toSorted(),
    irregular: entries.flatMap(({ file, regular, directory }) => (regular || directory ? [] : [file])).toSorted(),
  };
};

export const verify = async (root = packageRoot): Promise<ReadonlyArray<Mismatch>> => {
  const { files } = await readManifest(root);
  const listed: Readonly<Record<string, string>> = files;
  const { present, irregular } = await listSources(root);
  const digests = await Promise.all(present.filter((file) => Object.hasOwn(listed, file)).map(async (file) => ({ file, digest: await digestFile(path.join(root, file)) })));
  return [
    ...Object.keys(listed)
      .filter((file) => !present.includes(file))
      .map((file): Mismatch => ({ file, reason: "missing" })),
    ...present.filter((file) => !Object.hasOwn(listed, file)).map((file): Mismatch => ({ file, reason: "unlisted" })),
    ...irregular.map((file): Mismatch => ({ file, reason: "irregular" })),
    ...digests.filter(({ file, digest }) => listed[file] !== digest).map(({ file }): Mismatch => ({ file, reason: "digest" })),
  ];
};

const spawned = async (command: ReadonlyArray<string>, cwd: string) => {
  const child = Bun.spawn([...command], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
  if (code !== 0) throw new Error(`${command.join(" ")} exited with ${code}: ${stderr.trim()}`);
  return { stdout, stderr };
};

const run = async (command: ReadonlyArray<string>, cwd: string) => (await spawned(command, cwd)).stdout;

const removed = async (directory: string, attempts = 40): Promise<void> => {
  try {
    await rm(directory, { recursive: true, force: true });
  } catch (error) {
    const busy = error instanceof Error && "code" in error && (error.code === "EBUSY" || error.code === "EPERM");
    if (!busy || attempts <= 1) throw error;
    await Bun.sleep(250);
    return removed(directory, attempts - 1);
  }
};

const limited = async <A>(tasks: ReadonlyArray<() => Promise<A>>, width: number) => {
  const results: A[] = [];
  const queue = tasks.map((task, index) => [task, index] as const);
  const worker = async (): Promise<void> => {
    const next = queue.shift();
    if (next === undefined) return;
    results[next[1]] = await next[0]();
    return worker();
  };
  await Promise.all(Array.from({ length: Math.max(1, width) }, worker));
  return results;
};

type Asset = Manifest["icu"]["assets"][keyof Manifest["icu"]["assets"]];

interface Pinned {
  readonly bytes: number;
  readonly sha256: string;
}

const checkedAsset = async (manifest: Manifest, name: string, asset: Pinned, directory: string) => {
  const file = path.join(directory, name);
  const present = await readFile(file).catch(() => undefined);
  const bytes = present !== undefined && sha256(present) === asset.sha256 ? present : await download(`${manifest.icu.release}/${name}`, asset.sha256);
  if (bytes.length !== asset.bytes) throw new Error(`${name} has ${bytes.length} bytes, and the manifest pins ${asset.bytes}`);
  if (present === undefined || present !== bytes) await writeFile(file, bytes);
  return bytes;
};

const signedBy = async (manifest: Manifest, directory: string, name: string) => {
  const home = await mkdtemp(path.join(directory, "gpg-"));
  const relative = path.basename(home);
  try {
    await copyFile(path.join(packageRoot, "vendor", "release-signer.asc"), path.join(home, "signer.asc"));
    await run(["gpg", "--batch", "--no-autostart", "--homedir", relative, "--import", `${relative}/signer.asc`], directory);
    const { stdout } = await spawned(["gpg", "--batch", "--no-autostart", "--homedir", relative, "--status-fd", "1", "--verify", `${name}.asc`, name], directory);
    const valid = lines(stdout).flatMap((line) => /^\[GNUPG:\] VALIDSIG (\S+)/u.exec(line)?.[1] ?? []);
    if (!valid.includes(manifest.icu.signer)) throw new Error(`${name} carries no valid signature of ${manifest.icu.signer}`);
  } finally {
    await removed(home);
  }
};

const listedMd5 = (list: string, name: string) => lines(list).flatMap((line) => (line.endsWith(`*${name}`) ? [line.split(" ")[0] ?? ""] : []))[0];

const tarEntries = (archive: Uint8Array) => {
  const entries = new Map<string, Uint8Array>();
  const text = (from: number, length: number) => new TextDecoder().decode(archive.subarray(from, from + length)).replace(/\0.*$/su, "");
  let offset = 0;
  let longName: string | undefined;
  while (offset + 512 <= archive.length && archive[offset] !== 0) {
    const size = Number.parseInt(text(offset + 124, 12).trim() || "0", 8);
    const type = String.fromCharCode(archive[offset + 156] ?? 0);
    const prefix = text(offset + 345, 155);
    const body = archive.subarray(offset + 512, offset + 512 + size);
    const name = longName ?? (prefix === "" ? text(offset, 100) : `${prefix}/${text(offset, 100)}`);
    longName = undefined;
    if (type === "L") longName = new TextDecoder().decode(body).replace(/\0.*$/su, "");
    else if (type === "x") longName = /\d+ path=([^\n]+)\n/u.exec(new TextDecoder().decode(body))?.[1];
    else if (type === "0" || type === "\0") entries.set(name, body);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
};

const zipEntry = (archive: Uint8Array, wanted: string) => {
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  let end = archive.length - 22;
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end -= 1;
  if (end < 0) throw new Error("the zip archive has no end record");
  let entry = view.getUint32(end + 16, true);
  for (let index = 0; index < view.getUint16(end + 10, true); index += 1) {
    const method = view.getUint16(entry + 10, true);
    const compressed = view.getUint32(entry + 20, true);
    const nameLength = view.getUint16(entry + 28, true);
    const extraLength = view.getUint16(entry + 30, true);
    const commentLength = view.getUint16(entry + 32, true);
    const local = view.getUint32(entry + 42, true);
    const name = new TextDecoder().decode(archive.subarray(entry + 46, entry + 46 + nameLength));
    if (name === wanted) {
      const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
      const body = archive.subarray(start, start + compressed);
      return method === 0 ? body : new Uint8Array(inflateRawSync(body));
    }
    entry += 46 + nameLength + extraLength + commentLength;
  }
  throw new Error(`the zip archive holds no ${wanted}`);
};

const extracted = (name: string) => {
  if (name === "icu/LICENSE") return "upstream/LICENSE";
  if (/^icu\/source\/common\/[^/]+\.(?:cpp|h)$/u.test(name) || /^icu\/source\/common\/unicode\/[^/]+\.h$/u.test(name)) return `upstream/${name.slice("icu/source/".length)}`;
  if (name === "icu/source/stubdata/stubdata.cpp" || name === "icu/source/stubdata/stubdata.h") return `upstream/${name.slice("icu/source/".length)}`;
  return undefined;
};

export const fetchAssets = async (root = packageRoot) => {
  const manifest = await readManifest(root);
  const directory = assetDirectory(root);
  await mkdir(directory, { recursive: true });
  const assets: Readonly<Record<string, Asset>> = manifest.icu.assets;
  const fetched = new Map<string, Uint8Array>();
  for (const [name, asset] of Object.entries(assets)) {
    fetched.set(name, await checkedAsset(manifest, name, asset, directory));
    await checkedAsset(manifest, `${name}.asc`, asset.signature, directory);
    await signedBy(manifest, directory, name);
  }
  const archives = Object.entries(assets).filter(([, asset]) => asset.list !== "");
  for (const [name, asset] of archives) {
    const list = new TextDecoder().decode(fetched.get(asset.list));
    const bytes = fetched.get(name) ?? new Uint8Array();
    if (listedMd5(list, name) !== md5(bytes) || md5(bytes) !== asset.md5) throw new Error(`${name} has md5 ${md5(bytes)}, ${asset.list} lists ${listedMd5(list, name)}, and the manifest pins ${asset.md5}`);
  }
  await removed(path.join(root, "upstream"));
  for (const [name, body] of tarEntries(gunzipSync(fetched.get(manifest.icu.sources) ?? new Uint8Array()))) {
    const destination = extracted(name);
    if (destination === undefined) continue;
    await mkdir(path.dirname(path.join(root, destination)), { recursive: true });
    await writeFile(path.join(root, destination), body);
  }
  const data = zipEntry(fetched.get(manifest.icu.data.archive) ?? new Uint8Array(), manifest.icu.data.file);
  if (data.length !== manifest.icu.data.bytes || sha256(data) !== manifest.icu.data.sha256) throw new Error(`${manifest.icu.data.file} has sha256 ${sha256(data)}, and the manifest pins ${manifest.icu.data.sha256}`);
  await writeFile(dataFile(root), data);
  return { data: sha256(data), assets: Object.fromEntries(Object.entries(assets).map(([name, asset]) => [name, asset.sha256])) };
};

export const assetKey = async (root = packageRoot) => {
  const manifest = await readManifest(root);
  return sha256(new TextEncoder().encode(Object.entries(manifest.icu.assets).flatMap(([name, asset]) => [name, asset.sha256, asset.signature.sha256]).join("\n")));
};

const isCpp = (source: string) => source.endsWith(".cpp");

const resolveVisualStudioClang = () => {
  const vswhere = path.join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Microsoft Visual Studio", "Installer", "vswhere.exe");
  const found = Bun.spawnSync([vswhere, "-latest", "-products", "*", "-requires", "Microsoft.VisualStudio.Component.VC.Llvm.Clang", "-property", "installationPath"]);
  const installation = lines(found.stdout.toString())[0];
  if (found.exitCode !== 0 || installation === undefined) throw new Error(`vswhere finds no Visual Studio with its bundled Clang: ${found.stderr.toString().trim()}`);
  return path.join(installation, "VC", "Tools", "Llvm", "x64", "bin", "clang.exe");
};

let bundledClang: string | undefined;
const visualStudioClang = () => (bundledClang ??= resolveVisualStudioClang());

export const compilerOf = () => process.env["CC"] ?? (process.platform === "win32" ? visualStudioClang() : "cc");
export const cxxCompilerOf = () => process.env["CXX"] ?? (process.platform === "win32" ? visualStudioClang() : "c++");

const flagsOf = (manifest: Manifest, source: string) => [...manifest.defines, "-I", "upstream/common", ...(isCpp(source) ? ["-std=c++17"] : [])];

const linkArguments = (work: string, output: string, objects: ReadonlyArray<string>): ReadonlyArray<string> => {
  switch (process.platform) {
    case "darwin":
      return ["-shared", "-mmacosx-version-min=15.2", `-Wl,-install_name,@rpath/${libraryName()}`, ...exportedSymbols.flatMap((name) => ["-Wl,-exported_symbol", `-Wl,_${name}`]), "-o", output, ...objects];
    case "win32":
      return ["-shared", "-fms-runtime-lib=static", "-o", output, ...objects, "-ladvapi32", "-Wl,/Brepro"];
    default:
      return ["-shared", "-o", output, ...objects, "-static-libstdc++", "-static-libgcc", "-Wl,--exclude-libs,ALL", `-Wl,--version-script=${path.join(work, "exports.map")}`, "-lpthread", "-lm"];
  }
};

const positionFlags = () => (process.platform === "win32" ? ["-fms-runtime-lib=static"] : ["-fPIC", "-fvisibility=hidden"]);

export const inspect = async (file: string, cwd = path.dirname(file)): Promise<Pick<BuildRecord, "exports" | "libraries">> => {
  const named = (text: string) => lines(text).flatMap((line) => /^Name: (\S+)$/u.exec(line)?.[1] ?? []);
  switch (process.platform) {
    case "darwin":
      return {
        exports: lines(await run(["nm", "-gUj", file], cwd)).map((name) => name.replace(/^_/u, "")),
        libraries: lines(await run(["otool", "-L", file], cwd)).slice(1).map((line) => line.split(" ")[0] ?? "").filter((name) => !name.endsWith(libraryName())),
      };
    case "win32":
      return { exports: named(await run(["llvm-readobj", "--coff-exports", file], cwd)), libraries: named(await run(["llvm-readobj", "--coff-imports", file], cwd)) };
    default:
      return {
        exports: lines(await run(["nm", "-D", "--defined-only", "--format=just-symbols", file], cwd)),
        libraries: lines(await run(["readelf", "-d", file], cwd)).flatMap((line) => /\(NEEDED\).*\[(.+)\]/u.exec(line)?.[1] ?? []),
      };
  }
};

export const contained = (record: Pick<BuildRecord, "exports" | "libraries">) => ({
  extraExports: record.exports.filter((name) => !(exportedSymbols as ReadonlyArray<string>).includes(name)),
  missingExports: exportedSymbols.filter((name) => !record.exports.includes(name)),
  forbiddenLibraries: record.libraries.filter((name) => forbiddenLibrary.test(path.basename(name))),
});

const compilerVersion = async (compiler: string, cwd: string) => lines(await run([compiler, "--version"], cwd))[0] ?? "";

const toolchainCommands = (): ReadonlyArray<ReadonlyArray<string>> => [
  [compilerOf(), "--version"],
  [cxxCompilerOf(), "--version"],
  ...(process.platform === "darwin" ? [["xcrun", "--show-sdk-version"], ["ld", "-v"]] : []),
];

export const toolchainOf = async (root = packageRoot) => {
  const outputs = await Promise.all(
    toolchainCommands().map(async (command) => {
      const { stdout, stderr } = await spawned(command, root);
      return `${command.join(" ")}\n${stdout.trim()}\n${stderr.trim()}`;
    }),
  );
  return [...outputs, `ImageOS=${process.env["ImageOS"] ?? ""}`, `ImageVersion=${process.env["ImageVersion"] ?? ""}`].join("\n");
};

export const cacheKey = async (root = packageRoot) => {
  const inputs = [await manifestDigest(root), await digestFile(path.join(root, "build.ts")), await toolchainOf(root)];
  return `${target}-${sha256(new TextEncoder().encode(inputs.join("\n")))}`;
};

export const build = async (root = packageRoot, output = outputDirectory(root)): Promise<BuildRecord> => {
  const mismatches = await verify(root);
  if (mismatches.length > 0) throw new Error(`the sources differ from source-manifest.json: ${mismatches.map(({ file, reason }) => `${file} (${reason})`).join(", ")}`);
  const manifest = await readManifest(root);
  if (manifest.sources.some((source, index) => index > 0 && (manifest.sources[index - 1] ?? "") >= source)) throw new Error("the sources of source-manifest.json are not sorted");
  const data = await digestFile(dataFile(root));
  if (data !== manifest.icu.data.sha256) throw new Error(`${dataFile(root)} has sha256 ${data}, and the manifest pins ${manifest.icu.data.sha256}`);
  const work = await mkdtemp(path.join(tmpdir(), "ownmcp-icu-"));
  try {
    await writeFile(path.join(work, "exports.map"), `{ global: ${exportedSymbols.join("; ")}; local: *; };\n`);
    const common = ["-O2", ...(process.platform === "darwin" ? ["-mmacosx-version-min=15.2"] : []), ...positionFlags(), `-ffile-prefix-map=${root}=.`, `-ffile-prefix-map=${work}=.`];
    const objects = manifest.sources.map((_, index) => path.join(work, `${String(index).padStart(3, "0")}.o`));
    await limited(
      manifest.sources.map((source, index) => () => run([isCpp(source) ? cxxCompilerOf() : compilerOf(), ...common, ...flagsOf(manifest, source), "-c", source, "-o", objects[index] ?? ""], root)),
      availableParallelism(),
    );
    const linked = path.join(work, libraryName());
    await run([cxxCompilerOf(), ...linkArguments(work, linked, objects)], work);
    const shape = await inspect(linked);
    const { extraExports, missingExports, forbiddenLibraries } = contained(shape);
    if (extraExports.length + missingExports.length + forbiddenLibraries.length > 0) throw new Error(`the library is not self-contained: ${JSON.stringify({ extraExports, missingExports, forbiddenLibraries })}`);
    await mkdir(output, { recursive: true });
    const library = path.join(output, libraryName());
    await copyFile(linked, library);
    const record: BuildRecord = { target, sha256: await digestFile(library), data, manifest: await manifestDigest(root), compiler: await compilerVersion(cxxCompilerOf(), work), compilerPath: cxxCompilerOf(), ...shape };
    await writeFile(recordFile(output), `${JSON.stringify(record, null, 2)}\n`);
    return record;
  } finally {
    await removed(work);
  }
};

export const readRecord = async (root = packageRoot): Promise<BuildRecord> => JSON.parse(await readFile(recordFile(outputDirectory(root)), "utf8"));

export const verifyBuilt = async (root = packageRoot) => {
  const mismatches = await verify(root);
  const record = await readRecord(root);
  const stale = record.manifest !== (await manifestDigest(root)) || record.sha256 !== (await digestFile(libraryFile(root))) || record.data !== (await digestFile(dataFile(root)));
  return { mismatches, stale };
};

export const describeBuilt = async (member: string, dataMember: string, root = packageRoot) => ({
  ...(await readRecord(root)),
  member,
  dataMember,
  cacheKey: await cacheKey(root),
});

export const writeManifest = async (root = packageRoot) => {
  const manifest = await readManifest(root);
  const { present } = await listSources(root);
  const files = Object.fromEntries(await Promise.all(present.map(async (file) => [file, await digestFile(path.join(root, file))] as const)));
  const sources = present.filter((file) => file === "native/icu.c" || file === "upstream/stubdata/stubdata.cpp" || /^upstream\/common\/[^/]+\.cpp$/u.test(file));
  await writeFile(manifestFile(root), `${JSON.stringify({ ...manifest, sources, files }, null, 2)}\n`);
};

const copiedInputs = async (root: string, destination: string) => {
  const inputs = [...sourceDirectories, path.relative(root, manifestFile(root)), path.relative(root, dataFile(root))];
  await Promise.all(inputs.map((input) => cp(path.join(root, input), path.join(destination, input), { recursive: true })));
  return destination;
};

export const repeat = async (root = packageRoot, output = outputDirectory(root), buildInto: (root: string, output: string) => Promise<BuildRecord> = build) => {
  const left = await mkdtemp(path.join(tmpdir(), "ownmcp-icu-repeat-"));
  const right = await mkdtemp(path.join(tmpdir(), "ownmcp-icu-repeat-"));
  const elsewhere = await mkdtemp(path.join(tmpdir(), "ownmcp-icu-elsewhere-"));
  try {
    const first = await buildInto(root, left);
    const second = await buildInto(await copiedInputs(root, elsewhere), right);
    if (first.sha256 !== second.sha256) throw new Error(`the builds in ${root} and ${elsewhere} differ: ${first.sha256} ${second.sha256}`);
    await mkdir(output, { recursive: true });
    await Promise.all([libraryName(), "build-record.json"].map((name) => copyFile(path.join(left, name), path.join(output, name))));
    console.log(`${target} repeat build ${first.sha256}`);
    return first;
  } finally {
    await Promise.all([left, right, elsewhere].map((directory) => removed(directory)));
  }
};

if (import.meta.main) {
  const [command = "build", ...flags] = Bun.argv.slice(2);
  if (command === "fetch") {
    console.log(JSON.stringify(await fetchAssets()));
  } else if (command === "assets-key") {
    console.log(await assetKey());
  } else if (command === "manifest") {
    await writeManifest();
  } else if (command === "verify") {
    const { mismatches, stale } = await verifyBuilt();
    if (mismatches.length > 0 || stale) {
      console.error(`verify failed: ${JSON.stringify({ mismatches, stale })}`);
      process.exit(1);
    }
    console.log(`${target} verified ${(await readRecord()).sha256}`);
  } else if (command === "describe" && flags[0] !== undefined && flags[1] !== undefined) {
    console.log(JSON.stringify(await describeBuilt(flags[0], flags[1])));
  } else if (command === "key") {
    console.log(await cacheKey());
  } else if (command === "build") {
    const record = flags.includes("--repeat") ? await repeat() : await build();
    console.log(JSON.stringify(record));
  } else {
    console.error("usage: bun packages/icu/build.ts [fetch | assets-key | build [--repeat] | verify | describe <member> <data member> | key | manifest]");
    process.exit(2);
  }
}
