import { closeSync, mkdtempSync, openSync, readdirSync, readSync, rmdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { compareVersions } from "./deb.ts";

type Read = { readonly exitCode: number | null; readonly text: string };

export type Seal = {
  readonly app: string;
  readonly verify: Read;
  readonly details: string;
  readonly minimum: string;
  readonly members: readonly { readonly path: string; readonly details: string; readonly minimum: string }[];
};

const line = (details: string, pattern: RegExp) => details.split("\n").find((entry) => pattern.test(entry));

export const sealProblems = (seal: Seal) => [
  ...(seal.verify.exitCode === 0 ? [] : [`codesign --verify --strict --deep refuses ${seal.app}: ${seal.verify.text}`]),
  ...(line(seal.details, /^Sealed Resources version=2 /) === undefined ? [`${seal.app} has no version 2 resource seal`] : []),
  ...(seal.members.length === 0 ? [`${seal.app} holds no Mach-O file`] : []),
  ...seal.members.flatMap(({ path: member, details, minimum }) => [
    ...(line(details, /^Signature=adhoc$/) === undefined ? [`${member} has no ad hoc signature`] : []),
    ...(line(details, /^TeamIdentifier=not set$/) === undefined ? [`${member} names a Team ID`] : []),
    ...(/\bruntime\b/.test(line(details, /^CodeDirectory /) ?? "") ? [`${member} enables the hardened runtime`] : []),
    ...(compareVersions(minimum, seal.minimum) > 0 ? [`${member} needs macOS ${minimum}, and ${seal.app} opens from macOS ${seal.minimum} on`] : []),
  ]),
];

const magics = ["cffaedfe", "cefaedfe", "cafebabe"];

const isMachO = (file: string) => {
  const head = Buffer.alloc(4);
  const descriptor = openSync(file, "r");
  try {
    return readSync(descriptor, head, 0, 4, 0) === 4 && magics.includes(head.toString("hex"));
  } finally {
    closeSync(descriptor);
  }
};

const sh = (command: readonly string[]): Read => {
  const ran = Bun.spawnSync([...command], { stdout: "pipe", stderr: "pipe" });
  return { exitCode: ran.exitCode, text: `${ran.stdout.toString()}${ran.stderr.toString()}`.trim() };
};

const read = (command: readonly string[]) => {
  const { exitCode, text } = sh(command);
  if (exitCode !== 0) throw new Error(`${command.join(" ")} exited with ${exitCode}: ${text}`);
  return text;
};

export const minimumOf = (build: string) => {
  const minimum = /^\s*(?:minos|version) ([\d.]+)$/mu.exec(build)?.[1];
  if (minimum === undefined) throw new Error(`vtool names no lowest macOS: ${build}`);
  return minimum;
};

const details = (target: string) => sh(["codesign", "-dvv", target]).text;

export const readSeal = (app: string): Seal => ({
  app,
  verify: sh(["codesign", "--verify", "--strict", "--deep", app]),
  details: details(app),
  minimum: read(["plutil", "-extract", "LSMinimumSystemVersion", "raw", path.join(app, "Contents", "Info.plist")]),
  members: readdirSync(path.join(app, "Contents"), { recursive: true, encoding: "utf8" })
    .map((entry) => path.join(app, "Contents", entry))
    .filter((file) => statSync(file, { throwIfNoEntry: false })?.isFile() === true && isMachO(file))
    .sort()
    .map((file) => ({ path: path.relative(app, file), details: details(file), minimum: minimumOf(read(["vtool", "-show-build", file])) })),
});

const inDmg = <T>(dmg: string, read: (app: string) => T) => {
  const mount = mkdtempSync(path.join(tmpdir(), "ownmcp-seal-"));
  const attached = sh(["hdiutil", "attach", "-readonly", "-nobrowse", "-mountpoint", mount, dmg]);
  if (attached.exitCode !== 0) throw new Error(`hdiutil could not attach ${dmg}: ${attached.text}`);
  try {
    const [app, ...others] = readdirSync(mount).filter((entry) => entry.endsWith(".app"));
    if (app === undefined || others.length > 0) throw new Error(`${dmg} holds the apps [${readdirSync(mount).join(", ")}], and the check expects one.`);
    return read(path.join(mount, app));
  } finally {
    if (sh(["hdiutil", "detach", mount]).exitCode === 0) rmdirSync(mount);
  }
};

if (import.meta.main) {
  const packages = process.argv.slice(2);
  if (packages.length === 0) {
    console.error("Usage: bun scripts/release/seal.ts <dmg or app>...");
    process.exitCode = 1;
  }
  for (const file of packages) {
    const seal = file.endsWith(".dmg") ? inDmg(file, readSeal) : readSeal(file);
    console.log(`${file}\n${seal.details}\nmacOS ${seal.minimum}\n${seal.members.map((member) => `${member.path}: ${line(member.details, /^CodeDirectory /) ?? "unsigned"}, macOS ${member.minimum}`).join("\n")}\n`);
    for (const problem of sealProblems(seal)) {
      console.error(`::error::${path.basename(file)}: ${problem}`);
      process.exitCode = 1;
    }
  }
}
