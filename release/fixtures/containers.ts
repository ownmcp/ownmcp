import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { containers, darwinTree, type Tree, windowsTree } from "./synthetic.ts";

const writeTree = (tree: Tree, root: string) => {
  for (const [name, member] of tree) {
    const file = path.join(root, ...name.split("/"));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, member.bytes);
    chmodSync(file, member.mode);
  }
};

const run = (command: string, args: readonly string[], cwd?: string) => {
  const result = spawnSync(command, args, { stdio: "inherit", cwd });
  if (result.status !== 0) throw new Error(`${command} exits with ${result.status ?? result.signal}.`);
};

const installer = (tree: Tree, output: string) => {
  const directories = [...new Set([...tree.keys()].map((name) => path.posix.dirname(name)))].sort();
  return [
    "Unicode true",
    "SetCompress off",
    "CRCCheck off",
    'Name "OwnMCP"',
    `OutFile "${output}"`,
    "RequestExecutionLevel user",
    'InstallDir "$LOCALAPPDATA\\OwnMCP"',
    'VIProductVersion "0.1.0.0"',
    'VIAddVersionKey "ProductName" "OwnMCP"',
    'VIAddVersionKey "FileDescription" "OwnMCP"',
    'VIAddVersionKey "LegalCopyright" "OwnMCP fixture"',
    'VIAddVersionKey "FileVersion" "0.1.0"',
    'VIAddVersionKey "ProductVersion" "0.1.0"',
    "Section",
    ...directories.flatMap((directory) => [
      `SetOutPath "$INSTDIR${directory === "." ? "" : `\\${directory.replaceAll("/", "\\")}`}"`,
      ...[...tree.keys()].filter((name) => path.posix.dirname(name) === directory).map((name) => `File "payload/${name}"`),
    ]),
    "SectionEnd",
    "",
  ].join("\n");
};

const [step, work] = process.argv.slice(2);
if ((step !== "dmg" && step !== "nsis") || work === undefined) {
  console.error("Usage: bun release/fixtures/containers.ts <dmg|nsis> <empty work directory>");
  process.exit(2);
}
rmSync(work, { recursive: true, force: true });
const output = path.join(import.meta.dir, containers[step]);
mkdirSync(path.dirname(output), { recursive: true });
if (step === "dmg") {
  writeTree(darwinTree(), path.join(work, "volume", "OwnMCP.app"));
  run("xattr", ["-cr", path.join(work, "volume")]);
  rmSync(output, { force: true });
  run("hdiutil", ["create", "-quiet", "-srcfolder", path.join(work, "volume"), "-volname", "OwnMCP", "-fs", "HFS+", "-format", "UDRO", output]);
} else {
  writeTree(windowsTree(), path.join(work, "payload"));
  writeFileSync(path.join(work, "installer.nsi"), installer(windowsTree(), output));
  run("makensis", ["-V2", "-WX", "installer.nsi"], work);
}
console.log(output);
