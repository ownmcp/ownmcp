import { mkdtemp, rm } from "node:fs/promises";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

export const productionFlags = ["--compile-autoload-package-json", "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig", "--compile-exec-argv=--no-install"];

export const controlFlags = ["--compile-autoload-package-json", "--compile-autoload-dotenv", "--compile-autoload-bunfig"];

export const executable = (name: string) => (process.platform === "win32" ? `${name}.exe` : name);

export const engineEntry = path.join(import.meta.dir, "src", "main.ts");

export const engineOutfile = path.join(import.meta.dir, "dist", executable("ownmcp-engine"));

type Metafile = { readonly inputs: { readonly [file: string]: { readonly imports: readonly { readonly path: string; readonly external?: boolean }[] } } };

const builtins = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`), "bun"]);

const isBuiltin = (specifier: string) => builtins.has(specifier) || specifier.startsWith("bun:");

const unresolvedImports = (metafile: Metafile) =>
  Object.entries(metafile.inputs).flatMap(([file, input]) =>
    input.imports.filter((entry) => entry.external === true && !isBuiltin(entry.path)).map((entry) => `${entry.path} (imported by ${file})`),
  );

export const build = async (entry: string, outfile: string, flags: readonly string[] = productionFlags) => {
  const work = await mkdtemp(path.join(tmpdir(), "ownmcp-build-"));
  try {
    const metafile = path.join(work, "meta.json");
    const child = Bun.spawn([process.execPath, "build", "--compile", ...flags, `--metafile=${metafile}`, entry, "--outfile", outfile], { stdout: "pipe", stderr: "pipe" });
    const [output, errors, exitCode] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
    if (exitCode !== 0) throw new Error(`bun build exited with ${exitCode}.\n${output}${errors}`);
    const unresolved = unresolvedImports(await Bun.file(metafile).json());
    if (unresolved.length === 0) return outfile;
    await rm(outfile, { force: true });
    throw new Error(`The bundle of ${entry} leaves these imports unresolved:\n${unresolved.join("\n")}`);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
};

if (import.meta.main) {
  try {
    console.log(await build(engineEntry, engineOutfile));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
