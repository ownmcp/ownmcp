import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { authoredPackages, compilerOptionsFor } from "./check-boundaries.ts";
import { buildPackage, sharedSources } from "./package-form.ts";

const out = process.argv[2];
if (out === undefined) {
  console.error("usage: bun scripts/build-packages.ts <directory for the tarballs>");
  process.exit(2);
}
const root = process.cwd();
const optionsFor = compilerOptionsFor(root);
const hostOf = sharedSources();
await mkdir(out, { recursive: true });
const work = await mkdtemp(path.join(tmpdir(), "build-packages-"));
try {
  for (const unit of (await authoredPackages(root)).keys()) {
    const stage = path.join(work, path.basename(unit));
    const directory = path.join(root, unit);
    const failure = await buildPackage(directory, stage, optionsFor(directory), hostOf);
    if (failure !== "") throw new Error(`${unit}: ${failure}`);
    const pack = Bun.spawnSync([process.execPath, "pm", "pack", "--quiet", "--ignore-scripts", "--destination", path.resolve(out)], { cwd: stage });
    if (pack.exitCode !== 0) throw new Error(`${unit}: ${pack.stderr.toString()}`);
    console.log(path.join(out, path.basename(pack.stdout.toString().trim())));
  }
} finally {
  await rm(work, { recursive: true, force: true });
}
