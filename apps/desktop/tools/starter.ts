import path from "node:path";
import { type Components, localComponents, starterComponents } from "./components.ts";

export type Pinned = {
  readonly pin: string;
  readonly files: ReadonlyArray<{ readonly path: string; readonly starter: string; readonly sha256: string }>;
  readonly packages: Readonly<Record<string, { readonly declared: string; readonly locked: string }>>;
  readonly workspace: ReadonlyArray<string>;
  readonly components: Components;
};

export type Local = {
  readonly hash: (file: string) => string;
  readonly declared: Readonly<Record<string, string>>;
  readonly lock: string;
  readonly components: Components;
};

const desktop = path.join(import.meta.dir, "..");
const recordPath = path.join(desktop, "starter.json");
const manifests = ["package.json", "apps/web/package.json", "packages/ui/package.json"];

const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

const escaped = (name: string) => name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

export const lockedVersion = (lock: string, name: string) => new RegExp(`^ {4}"${escaped(name)}": \\["${escaped(name)}@([^"]+)"`, "m").exec(lock)?.[1];

const delta = (ours: string, theirs: string) => {
  const [own, starter] = [ours.split(" "), theirs.split(" ")];
  return [...own.filter((token) => !starter.includes(token)).map((token) => `+${token}`), ...starter.filter((token) => !own.includes(token)).map((token) => `-${token}`)];
};

export const mismatches = (pinned: Pinned, local: Local): ReadonlyArray<string> => [
  ...pinned.files.filter((file) => local.hash(file.path) !== file.sha256).map((file) => `${file.path} differs from ${file.starter} at ${pinned.pin.slice(0, 10)}`),
  ...Object.entries(local.declared).flatMap(([name, declared]) => {
    const starter = pinned.packages[name];
    if (starter === undefined || pinned.workspace.includes(name)) return [];
    const locked = lockedVersion(local.lock, name);
    return [
      ...(declared === starter.declared ? [] : [`${name} is declared as ${declared}, the starter declares ${starter.declared}`]),
      ...(locked === starter.locked ? [] : [`${name} resolves to ${locked ?? "nothing"}, the starter resolves ${starter.locked}`]),
    ];
  }),
  ...Object.entries(pinned.components).flatMap(([name, theirs]) => {
    const changed = delta(local.components[name] ?? "", theirs);
    return changed.length === 0 ? [] : [`${name} differs from the starter at ${pinned.pin.slice(0, 10)}: ${changed.join(" ")}`];
  }),
];

type Manifest = { readonly dependencies?: Record<string, string>; readonly devDependencies?: Record<string, string> };

const directOf = (manifest: Manifest) => ({ ...manifest.dependencies, ...manifest.devDependencies });

export const readLocal = async (): Promise<Local> => {
  const manifest: Manifest = await Bun.file(path.join(desktop, "package.json")).json();
  const lock = await Bun.file(path.join(desktop, "..", "..", "bun.lock")).text();
  const hashes = new Map<string, string>();
  const pinned: Pinned = await Bun.file(recordPath).json();
  for (const file of pinned.files) hashes.set(file.path, sha256(await Bun.file(path.join(desktop, file.path)).bytes()));
  return { hash: (file) => hashes.get(file) ?? "", declared: directOf(manifest), lock, components: localComponents(Object.keys(pinned.components)) };
};

const fetchStarter = async (pin: string, file: string) => {
  const response = await fetch(`https://raw.githubusercontent.com/stickerdaniel/saas-starter/${pin}/${file}`);
  if (!response.ok) throw new Error(`The starter pin has no ${file}: ${response.status}.`);
  return new Uint8Array(await response.arrayBuffer());
};

const refreshed = async (current: Pinned): Promise<Pinned> => {
  const text = async (file: string) => new TextDecoder().decode(await fetchStarter(current.pin, file));
  const lock = await text("bun.lock");
  const declared: Record<string, string> = {};
  for (const file of manifests) Object.assign(declared, directOf(JSON.parse(await text(file))));
  const packages = Object.fromEntries(
    Object.entries(declared)
      .filter(([, version]) => /^\d/.test(version))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, version]) => [name, { declared: version, locked: lockedVersion(lock, name) ?? "" }]),
  );
  const files = await Promise.all(current.files.map(async (file) => ({ ...file, sha256: sha256(await fetchStarter(current.pin, file.starter)) })));
  return { pin: current.pin, files, packages, workspace: current.workspace, components: await starterComponents(text) };
};

if (import.meta.main) {
  const current: Pinned = await Bun.file(recordPath).json();
  const fresh = await refreshed(current);
  if (process.argv.includes("--write")) {
    await Bun.write(recordPath, `${JSON.stringify(fresh, null, 2)}\n`);
  } else if (JSON.stringify(fresh) !== JSON.stringify(current)) {
    console.error(`starter.json differs from the starter at ${current.pin.slice(0, 10)}. Run bun tools/starter.ts --write.`);
    process.exit(1);
  }
  const found = mismatches(fresh, await readLocal());
  for (const line of found) console.error(line);
  if (found.length > 0) process.exit(1);
  console.log(`The desktop matches the starter at ${current.pin.slice(0, 10)}.`);
}
