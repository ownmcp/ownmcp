import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";
import { loadCarrier } from "./index.ts";
import type manifestShape from "./source-manifest.json";

export type Manifest = typeof manifestShape;

export interface Mismatch {
  readonly file: string;
  readonly reason: "missing" | "unlisted" | "digest" | "irregular";
}

export interface BuildRecord {
  readonly target: string;
  readonly sha256: string;
  readonly manifest: string;
  readonly compiler: string;
  readonly exports: ReadonlyArray<string>;
  readonly libraries: ReadonlyArray<string>;
}

export const packageRoot = import.meta.dir;
export const target = `${process.platform}-${process.arch}`;
export const outputDirectory = (root = packageRoot) => path.join(root, "build", target);
export const addonFile = (root = packageRoot) => path.join(outputDirectory(root), "sqlcipher.node");
const recordFile = (directory: string) => path.join(directory, "build-record.json");
const manifestFile = (root: string) => path.join(root, "source-manifest.json");
const sourceDirectories = ["vendor", "native"];

const lines = (text: string) => text.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line !== "");
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const digestFile = async (file: string) => sha256(await readFile(file));

export const readManifest = async (root = packageRoot): Promise<Manifest> => JSON.parse(await readFile(manifestFile(root), "utf8"));
export const manifestDigest = (root = packageRoot) => digestFile(manifestFile(root));

const listSources = async (root: string) => {
  const entries = (
    await Promise.all(sourceDirectories.map(async (directory) => readdir(path.join(root, directory), { recursive: true, withFileTypes: true })))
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

const flagsOf = (manifest: Manifest, root: string, source: string): ReadonlyArray<string> => {
  const vendor = path.join(root, "vendor");
  const tomcrypt = ["-I", path.join(vendor, "libtomcrypt", "src", "headers")];
  if (source.startsWith("vendor/libtomcrypt/")) return [...manifest.libtomcrypt.flags, ...tomcrypt];
  if (source === "vendor/sqlcipher/sqlite3.c") return [...manifest.defines, ...tomcrypt];
  if (source === "native/sqlcipher.c") return [...manifest.defines, "-DNODE_GYP_MODULE_NAME=sqlcipher", "-I", path.join(vendor, "sqlcipher"), "-I", path.join(vendor, "node-api-headers", "include")];
  return [];
};

const machineOf = (arch: string) => (arch === "arm64" ? "arm64" : "i386:x86-64");

const linkArguments = (root: string, work: string, output: string, objects: ReadonlyArray<string>): ReadonlyArray<string> => {
  switch (process.platform) {
    case "darwin":
      return ["-shared", "-mmacosx-version-min=15.2", "-undefined", "dynamic_lookup", "-Wl,-install_name,@rpath/sqlcipher.node", "-o", output, ...objects];
    case "win32":
      return ["-shared", "-o", output, ...objects, path.join(work, "node.lib"), "-ldelayimp", "-lbcrypt", "-Wl,/DELAYLOAD:node.exe", "-Wl,/Brepro", "-Wl,/emittoolversioninfo:no"];
    default:
      return ["-shared", "-o", output, ...objects, "-lpthread", "-lm"];
  }
};

export const inspect = async (file: string, cwd = path.dirname(file)): Promise<Pick<BuildRecord, "exports" | "libraries">> => {
  const named = (text: string) => lines(text).flatMap((line) => /^Name: (\S+)$/u.exec(line)?.[1] ?? []);
  switch (process.platform) {
    case "darwin":
      return {
        exports: lines(await run(["nm", "-gUj", file], cwd)).map((name) => name.replace(/^_/u, "")),
        libraries: lines(await run(["otool", "-L", file], cwd)).slice(1).map((line) => line.split(" ")[0] ?? "").filter((name) => !name.endsWith("sqlcipher.node")),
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

export const compilerOf = () => process.env["CC"] ?? (process.platform === "win32" ? "clang" : "cc");
const compilerVersion = async (compiler: string, cwd: string) => lines(await run([compiler, "--version"], cwd))[0] ?? "";

const toolchainCommands = (): ReadonlyArray<ReadonlyArray<string>> => [
  [compilerOf(), "--version"],
  ...(process.platform === "darwin" ? [["xcrun", "--show-sdk-version"], ["ld", "-v"]] : []),
];

export const toolchainOf = async (root = packageRoot) => {
  const outputs = await Promise.all(toolchainCommands().map(async (command) => {
    const { stdout, stderr } = await spawned(command, root);
    return `${command.join(" ")}\n${stdout.trim()}\n${stderr.trim()}`;
  }));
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
  const compiler = compilerOf();
  const work = await mkdtemp(path.join(tmpdir(), "ownmcp-sqlcipher-"));
  try {
    const position = process.platform === "win32" ? [] : ["-fPIC", "-fvisibility=hidden"];
    const common = ["-O2", ...(process.platform === "darwin" ? ["-mmacosx-version-min=15.2"] : []), ...position, `-ffile-prefix-map=${root}=.`, `-ffile-prefix-map=${work}=.`];
    const objects = manifest.sources.map((_, index) => path.join(work, `${String(index).padStart(3, "0")}.o`));
    await limited(
      manifest.sources.map((source, index) => () => run([compiler, ...common, ...flagsOf(manifest, root, source), "-c", path.join(root, source), "-o", objects[index] ?? ""], work)),
      availableParallelism(),
    );
    if (process.platform === "win32") await run(["llvm-dlltool", "-d", path.join(root, "vendor", "node-api-headers", "def", "node_api.def"), "-l", path.join(work, "node.lib"), "-m", machineOf(process.arch)], work);
    const linked = path.join(work, "sqlcipher.node");
    await run([compiler, ...linkArguments(root, work, linked, objects)], work);
    await mkdir(output, { recursive: true });
    const addon = path.join(output, "sqlcipher.node");
    await copyFile(linked, addon);
    const record: BuildRecord = {
      target,
      sha256: await digestFile(addon),
      manifest: await manifestDigest(root),
      compiler: await compilerVersion(compiler, work),
      ...(await inspect(addon)),
    };
    await writeFile(recordFile(output), `${JSON.stringify(record, null, 2)}\n`);
    return record;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
};

export const readRecord = async (root = packageRoot): Promise<BuildRecord> => JSON.parse(await readFile(recordFile(outputDirectory(root)), "utf8"));

export const verifyBuilt = async (root = packageRoot) => {
  const mismatches = await verify(root);
  const record = await readRecord(root);
  const stale = record.manifest !== (await manifestDigest(root)) || record.sha256 !== (await digestFile(addonFile(root)));
  return { mismatches, stale };
};

export const describeBuilt = async (member: string, root = packageRoot) => ({
  ...(await readRecord(root)),
  member,
  cacheKey: await cacheKey(root),
  info: loadCarrier(addonFile(root)).info(),
});

export const writeManifest = async (root = packageRoot) => {
  const manifest = await readManifest(root);
  const { present } = await listSources(root);
  const files = Object.fromEntries(await Promise.all(present.map(async (file) => [file, await digestFile(path.join(root, file))] as const)));
  await writeFile(manifestFile(root), `${JSON.stringify({ ...manifest, files }, null, 2)}\n`);
};

export const repeat = async (root = packageRoot, output = outputDirectory(root), buildInto: (root: string, output: string) => Promise<BuildRecord> = build) => {
  const left = await mkdtemp(path.join(tmpdir(), "ownmcp-sqlcipher-repeat-"));
  const right = await mkdtemp(path.join(tmpdir(), "ownmcp-sqlcipher-repeat-"));
  try {
    const first = await buildInto(root, left);
    const second = await buildInto(root, right);
    if (first.sha256 !== second.sha256) throw new Error(`two builds differ: ${first.sha256} ${second.sha256}`);
    await mkdir(output, { recursive: true });
    await Promise.all(["sqlcipher.node", "build-record.json"].map((name) => copyFile(path.join(left, name), path.join(output, name))));
    console.log(`${target} repeat build ${first.sha256}`);
    return first;
  } finally {
    await Promise.all([left, right].map((directory) => rm(directory, { recursive: true, force: true })));
  }
};

if (import.meta.main) {
  const [command = "build", ...flags] = Bun.argv.slice(2);
  if (command === "manifest") {
    await writeManifest();
  } else if (command === "verify") {
    const { mismatches, stale } = await verifyBuilt();
    if (mismatches.length > 0 || stale) {
      console.error(`verify failed: ${JSON.stringify({ mismatches, stale })}`);
      process.exit(1);
    }
    console.log(`${target} verified ${(await readRecord()).sha256}`);
  } else if (command === "describe" && flags[0] !== undefined) {
    console.log(JSON.stringify(await describeBuilt(flags[0])));
  } else if (command === "key") {
    console.log(await cacheKey());
  } else if (command === "build") {
    const record = flags.includes("--repeat") ? await repeat() : await build();
    console.log(JSON.stringify(record));
  } else {
    console.error("usage: bun packages/sqlcipher/build.ts [build [--repeat] | verify | describe <member> | key | manifest]");
    process.exit(2);
  }
}
