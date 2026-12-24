import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { logoFile } from "@ownmcp/format/brand";
import { recipeFile } from "@ownmcp/format/directory";
import { compile, engineEntry, hostBuild, previewEntry, productionFlags, unresolved } from "./build.ts";
import { parseBuildMarker } from "./src/version.ts";

const engineMember = "usr/bin/ownmcp-engine";

const ran = async (command: readonly string[]) => {
  const child = Bun.spawn([...command], { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  const [errors, exitCode] = await Promise.all([child.stderr.text(), child.exited]);
  if (exitCode !== 0) throw new Error(errors.trim() === "" ? `${command[0]} exited with ${exitCode}.` : errors.trim());
};

const entryOf = (directory: string) => {
  const textOf = (name: string, file: string) => `import ${name} from ${JSON.stringify(path.join(directory, file))} with { type: "text" };`;
  return [textOf("recipe", recipeFile), textOf("logo", logoFile), `import { runPreview } from ${JSON.stringify(previewEntry)};`, "await runPreview({ recipe, logo });", ""].join("\n");
};

const working = async <A>(use: (directory: string) => Promise<A>) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ownmcp-preview-"));
  try {
    return await use(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

export const buildPreview = async (recipeDirectory: string, outfile: string, id?: string) => {
  const directory = path.resolve(recipeDirectory);
  await ran([process.execPath, engineEntry, "cli", "recipe", "validate", directory]);
  return working(async (work) => {
    const entry = path.join(work, "entry.ts");
    await writeFile(entry, entryOf(directory));
    return compile(entry, outfile, productionFlags, [unresolved], id);
  });
};

export const buildIdIn = (engine: Uint8Array) => {
  const [marker, ...others] = new Set(Buffer.from(engine).toString("latin1").match(/ownmcp-build:[a-z0-9_-]+:[A-Za-z0-9._-]{1,64}/g));
  if (marker === undefined || others.length > 0) throw new Error(`The engine of the package names ${others.length === 0 ? "no build" : "more than one build"}.`);
  const { target, id } = parseBuildMarker(marker);
  const host = hostBuild(id).target;
  if (target !== host) throw new Error(`The package is for ${target}, and this computer builds an engine for ${host}.`);
  return id;
};

const md5 = (bytes: Uint8Array) => createHash("md5").update(bytes).digest("hex");

export const packPreview = (recipeDirectory: string, deb: string, outfile: string) =>
  working(async (work) => {
    const root = path.join(work, "root");
    await ran(["dpkg-deb", "-R", deb, root]);
    const engine = path.join(root, engineMember);
    const released = await readFile(engine);
    await buildPreview(recipeDirectory, engine, buildIdIn(released));
    const sums = path.join(root, "DEBIAN", "md5sums");
    const [before, after] = [`${md5(released)}  ${engineMember}`, `${md5(await readFile(engine))}  ${engineMember}`];
    const listed = await readFile(sums, "utf8");
    if (!listed.split("\n").includes(before)) throw new Error(`The package lists no checksum of its ${engineMember}.`);
    await writeFile(sums, listed.replace(before, after));
    const control = path.join(root, "DEBIAN", "control");
    await writeFile(control, (await readFile(control, "utf8")).replace(/^Version: .*$/mu, "$&~preview"));
    await mkdir(path.dirname(outfile), { recursive: true });
    await ran(["dpkg-deb", "--root-owner-group", "-b", root, outfile]);
    return outfile;
  });

if (import.meta.main) {
  const [recipeDirectory, deb] = process.argv.slice(2);
  try {
    if (recipeDirectory === undefined || deb === undefined || !deb.endsWith(".deb")) throw new Error("Usage: bun run build:engine:preview <recipe directory> <package.deb>");
    console.log(await packPreview(recipeDirectory, deb, path.join(import.meta.dir, "dist", `${path.basename(deb, ".deb")}-preview.deb`)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
