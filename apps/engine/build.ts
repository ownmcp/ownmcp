import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Build, buildIdPattern, buildMarker, type Target } from "./src/version.ts";

const hostTargets: { readonly [host: string]: Target } = { "darwin-arm64": "darwin-aarch64", "win32-x64": "windows-x86_64", "linux-x64": "linux-x86_64" };

export const hostBuild = (id = process.env.OWNMCP_BUILD_ID ?? "development"): Build => {
  if (!buildIdPattern.test(id)) throw new Error(`OWNMCP_BUILD_ID ${JSON.stringify(id)} does not match ${buildIdPattern}.`);
  return { target: hostTargets[`${process.platform}-${process.arch}`] ?? "development", id };
};

export const productionFlags = ["--compile-autoload-package-json", "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig", "--compile-exec-argv=--no-install"];

export const controlFlags = ["--compile-autoload-package-json", "--compile-autoload-dotenv", "--compile-autoload-bunfig"];

export const executable = (name: string) => (process.platform === "win32" ? `${name}.exe` : name);

export const engineEntry = path.join(import.meta.dir, "src", "main.ts");

export const engineOutfile = path.join(import.meta.dir, "dist", executable("ownmcp-engine"));

export const launcherRoot = path.join(import.meta.dir, "launcher");

export const launchers = ["ownmcp", "ownmcp-stdio"] as const;

export const buildLaunchers = async (directory = path.join(import.meta.dir, "dist")) => {
  const child = Bun.spawn(["cargo", "build", "--release", "--locked"], { cwd: launcherRoot, stdout: "pipe", stderr: "pipe" });
  const [output, errors, exitCode] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
  if (exitCode !== 0) throw new Error(`cargo build exited with ${exitCode}.\n${output}${errors}`);
  await mkdir(directory, { recursive: true });
  return Promise.all(
    launchers.map(async (name) => {
      const outfile = path.join(directory, executable(name));
      await copyFile(path.join(launcherRoot, "target", "release", executable(name)), outfile);
      return outfile;
    }),
  );
};

export const developmentEntry = path.join(import.meta.dir, "src", "development.ts");

export const developmentAllowlist = path.join(import.meta.dir, "src", "development-allowlist.ts");

const developmentSources = new Set([developmentEntry, developmentAllowlist]);

export const previewEntry = path.join(import.meta.dir, "src", "preview.ts");

export const developmentOutfile = path.join(import.meta.dir, "dist", executable("ownmcp-engine-development"));

type Metafile = { readonly inputs: { readonly [file: string]: { readonly imports: readonly { readonly path: string; readonly external?: boolean }[] } } };

const builtins = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`), "bun"]);

const isBuiltin = (specifier: string) => builtins.has(specifier) || specifier.startsWith("bun:");

const unresolvedImports = (metafile: Metafile) =>
  Object.entries(metafile.inputs).flatMap(([file, input]) =>
    input.imports.filter((entry) => entry.external === true && !isBuiltin(entry.path)).map((entry) => `${entry.path} (imported by ${file})`),
  );

const developmentModule = /(?:^|[\\/])effect[\\/]dist[\\/]devtools[\\/]/;

export const developmentInputs = (metafile: Metafile, root: string) =>
  Object.keys(metafile.inputs).filter((file) => developmentSources.has(path.resolve(root, file)) || developmentModule.test(file));

const developmentMarkers = ["effect/devtools/DevToolsClient"];

export const markedOutput = async (outfile: string) => {
  const output = Buffer.from(await Bun.file(outfile).arrayBuffer());
  return developmentMarkers.filter((marker) => output.includes(marker));
};

type Refusal = (metafile: Metafile, written: string) => Promise<string | undefined>;

const listed = (reason: string, found: readonly string[]) => (found.length === 0 ? undefined : `${reason}:\n${found.join("\n")}`);

export const unresolved: Refusal = async (metafile) => listed("leaves these imports unresolved", unresolvedImports(metafile));

const development: Refusal = async (metafile, written) =>
  listed("holds development code", [
    ...developmentInputs(metafile, process.cwd()).map((file) => `${file} (an input of the bundle)`),
    ...(await markedOutput(written)).map((marker) => `${marker} (a string of the output)`),
  ]);

const previewMarker = "This is a preview of OwnMCP with a built-in recipe.";

const preview: Refusal = async (metafile, written) =>
  listed("holds the preview", [
    ...Object.keys(metafile.inputs).filter((file) => path.resolve(file) === previewEntry).map((file) => `${file} (an input of the bundle)`),
    ...(Buffer.from(await Bun.file(written).arrayBuffer()).includes(previewMarker) ? [`${previewMarker} (a string of the output)`] : []),
  ]);

const writtenFile = (outfile: string) => (process.platform === "win32" && !outfile.endsWith(".exe") ? `${outfile}.exe` : outfile);

export const compile = async (entry: string, outfile: string, flags: readonly string[], refusals: readonly Refusal[], id?: string) => {
  const work = await mkdtemp(path.join(tmpdir(), "ownmcp-build-"));
  try {
    const metafile = path.join(work, "meta.json");
    const define = `OWNMCP_BUILD=${JSON.stringify(buildMarker(hostBuild(id)))}`;
    const mirror = path.join(import.meta.dir, "..", "..", "packages", "mirror");
    const child = Bun.spawn([process.execPath, "build", "--compile", ...flags, "--define", define, `--metafile=${metafile}`, "--root", mirror, entry, path.join(mirror, "credential-linux-worker.ts"), "--outfile", outfile], { stdout: "pipe", stderr: "pipe" });
    const [output, errors, exitCode] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
    if (exitCode !== 0) throw new Error(`bun build exited with ${exitCode}.\n${output}${errors}`);
    const meta: Metafile = await Bun.file(metafile).json();
    const written = writtenFile(outfile);
    const reasons = (await Promise.all(refusals.map((refusal) => refusal(meta, written)))).filter((reason) => reason !== undefined);
    if (reasons.length === 0) return outfile;
    await rm(written, { force: true });
    throw new Error(reasons.map((reason) => `The bundle of ${entry} ${reason}`).join("\n"));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
};

export const build = (entry: string, outfile: string, flags: readonly string[] = productionFlags) => compile(entry, outfile, flags, [unresolved, development, preview]);

export const buildDevelopment = (outfile = developmentOutfile) => compile(developmentEntry, outfile, productionFlags, [unresolved]);

if (import.meta.main) {
  try {
    if (process.argv[2] === "development") console.log(await buildDevelopment());
    else console.log([await build(engineEntry, engineOutfile), ...(await buildLaunchers())].join("\n"));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
