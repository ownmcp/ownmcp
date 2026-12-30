import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { version } from "../../apps/engine/src/version.ts";

export const floor = { system: "debian", release: "13", glibc: "2.41" } as const;

export const gstPlugin = { file: "usr/lib/ownmcp/gstreamer-1.0/libgsttauriasset.so", sha256: "7e94585bd146e20022df4fee574f10967840bae9ded3b5099a13b182cdb0d2f8" } as const;

export const expectedControl = { Package: "ownmcp", Version: version, Architecture: "amd64", Description: "Gives AI agents access to your own accounts on your own device" } as const;

export const expectedDepends = [`libc6 (>= ${floor.glibc})`, "libayatana-appindicator3-1", "xvfb", "xauth", "openbox", "libwebkit2gtk-4.1-0", "libgtk-3-0"] as const;

export const expectedFiles = [
  "usr/bin/ownmcp",
  "usr/bin/ownmcp-desktop",
  "usr/bin/ownmcp-engine",
  "usr/bin/ownmcp-stdio",
  "usr/lib/ownmcp/repair.txt",
  "usr/lib/ownmcp/guides/local.txt",
  "usr/lib/ownmcp/guides/leave-client.txt",
  "usr/lib/ownmcp/guides/start-fresh.txt",
  "usr/lib/ownmcp/guides/signed-out.txt",
  "usr/lib/ownmcp/guides/events.txt",
  "usr/lib/ownmcp/guides/tailscale.txt",
  "usr/lib/ownmcp/guides/leave-remote.txt",
  "usr/share/applications/ownmcp.desktop",
  "usr/share/icons/hicolor/32x32/apps/ownmcp-desktop.png",
  "usr/share/icons/hicolor/48x48/apps/ownmcp-desktop.png",
  "usr/share/icons/hicolor/128x128/apps/ownmcp-desktop.png",
  "usr/share/icons/hicolor/256x256@2/apps/ownmcp-desktop.png",
  gstPlugin.file,
] as const;

export type Inventory = {
  readonly control: ReadonlyMap<string, string>;
  readonly files: ReadonlyMap<string, string>;
  readonly desktopEntry: string;
  readonly glibc: ReadonlyMap<string, string>;
};

export type Image = { readonly system: string; readonly release: string; readonly glibc: string };

export const parseControl = (text: string): ReadonlyMap<string, string> =>
  new Map(text.split("\n").flatMap((line) => (/^[A-Za-z][A-Za-z0-9-]*:/.test(line) ? [[line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 1).trim()] as const] : [])));

export const parseDepends = (field: string) => field.split(",").map((entry) => entry.trim()).filter((entry) => entry !== "");

export const compareVersions = (left: string, right: string) => {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
};

export const highestGlibc = (objdump: string) =>
  [...objdump.matchAll(/\bGLIBC_(\d+(?:\.\d+)+)\b/g)].map((match) => match[1] ?? "").reduce<string | undefined>((highest, found) => (highest === undefined || compareVersions(found, highest) > 0 ? found : highest), undefined);

export const imageProblems = (image: Image) =>
  [
    image.system === floor.system && image.release === floor.release ? [] : [`the build image is ${image.system} ${image.release}, and the DEB builds on ${floor.system} ${floor.release}`],
    image.glibc === floor.glibc ? [] : [`the build image has glibc ${image.glibc}, and the floor is glibc ${floor.glibc}`],
  ].flat();

export const inventoryProblems = (inventory: Inventory) => {
  const control = Object.entries(expectedControl).flatMap(([field, expected]) => (inventory.control.get(field) === expected ? [] : [`control ${field} is ${JSON.stringify(inventory.control.get(field) ?? null)}, expected ${JSON.stringify(expected)}`]));
  const depends = parseDepends(inventory.control.get("Depends") ?? "");
  const dependsProblem = JSON.stringify([...depends].sort()) === JSON.stringify([...expectedDepends].sort()) ? [] : [`Depends lists ${JSON.stringify(depends)}, expected ${JSON.stringify(expectedDepends)}`];
  const missing = expectedFiles.filter((file) => !inventory.files.has(file)).map((file) => `${file} is missing`);
  const plugin = inventory.files.get(gstPlugin.file);
  const pluginProblem = plugin === undefined || plugin === gstPlugin.sha256 ? [] : [`${gstPlugin.file} has SHA-256 ${plugin}, and the bundler pins ${gstPlugin.sha256}`];
  const entryProblems = [/^Name=OwnMCP$/m.test(inventory.desktopEntry) ? [] : ["the desktop entry is not named OwnMCP"], /^Categories=Utility;$/m.test(inventory.desktopEntry) ? [] : ["the desktop entry is outside the category Utility"], /^Exec=ownmcp-desktop %U$/m.test(inventory.desktopEntry) ? [] : ["the desktop entry starts no ownmcp-desktop with %U"], /^MimeType=(?:.*;)?x-scheme-handler\/ownmcp(?:;|$)/m.test(inventory.desktopEntry) ? [] : ["the desktop entry declares no ownmcp scheme"]].flat();
  const glibc = [...inventory.glibc].flatMap(([file, highest]) => (compareVersions(highest, floor.glibc) > 0 ? [`${file} needs GLIBC_${highest}, above the floor ${floor.glibc}`] : []));
  return [...control, ...dependsProblem, ...missing, ...pluginProblem, ...entryProblems, ...glibc];
};

const run = (command: readonly string[]) => {
  const ran = Bun.spawnSync([...command], { stdout: "pipe", stderr: "pipe" });
  if (ran.exitCode !== 0) throw new Error(`${command.join(" ")} exited with ${ran.exitCode}: ${ran.stderr.toString()}`);
  return ran.stdout.toString();
};

const walk = (root: string, directory = root): readonly string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return walk(root, full);
    return entry.isFile() ? [path.relative(root, full).split(path.sep).join("/")] : [];
  });

const isElf = (file: string) => statSync(file).size > 4 && readFileSync(file).subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]));

export const readInventory = (deb: string): Inventory => {
  const root = mkdtempSync(path.join(tmpdir(), "ownmcp-deb-"));
  try {
    run(["dpkg-deb", "-x", deb, root]);
    const listed = walk(root);
    const files = new Map(listed.map((file) => [file, createHash("sha256").update(readFileSync(path.join(root, file))).digest("hex")] as const));
    const glibc = new Map(listed.filter((file) => isElf(path.join(root, file))).flatMap((file) => {
      const highest = highestGlibc(run(["objdump", "-p", path.join(root, file)]));
      return highest === undefined ? [] : [[file, highest] as const];
    }));
    const entry = listed.find((file) => file.startsWith("usr/share/applications/") && file.endsWith(".desktop"));
    return { control: parseControl(run(["dpkg-deb", "-f", deb])), files, desktopEntry: entry === undefined ? "" : readFileSync(path.join(root, entry), "utf8"), glibc };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

export const parseOsRelease = (text: string): ReadonlyMap<string, string> =>
  new Map(text.split("\n").flatMap((line) => {
    const match = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    return match === null ? [] : [[match[1] ?? "", (match[2] ?? "").replace(/^"(.*)"$/, "$1")] as const];
  }));

export const readImage = (): Image => {
  const release = parseOsRelease(readFileSync("/etc/os-release", "utf8"));
  return { system: release.get("ID") ?? "", release: release.get("VERSION_ID") ?? "", glibc: run(["getconf", "GNU_LIBC_VERSION"]).trim().replace(/^glibc /, "") };
};

const report = (record: object, problems: readonly string[]) => {
  console.log(JSON.stringify(record, (_, value: unknown) => (value instanceof Map ? Object.fromEntries(value) : value), 2));
  for (const problem of problems) console.error(`::error::${problem}`);
  process.exitCode = problems.length === 0 ? 0 : 1;
};

if (import.meta.main) {
  const [command, deb] = process.argv.slice(2);
  if (command === "image") {
    const image = readImage();
    report(image, imageProblems(image));
  } else if (command === "inventory" && deb !== undefined) {
    const inventory = readInventory(deb);
    report({ deb, control: inventory.control, glibc: inventory.glibc, files: inventory.files }, inventoryProblems(inventory));
  } else {
    console.error("Usage: bun scripts/release/deb.ts image | inventory <file.deb>");
    process.exitCode = 1;
  }
}
