import { readdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { Result } from "effect";
import { decodeLock } from "../../apps/engine/src/bridge/lock.ts";
import { latin1, type Payload } from "../formats.ts";
import type { Build, Manifest } from "../manifest.ts";
import { type Kind, kindsOf, type Target, targets } from "../targets.ts";
import { sha256 } from "../tuf/metadata.ts";
import { lockName, markerPattern, octalMode, payloadsOf, production, type Tools, verify } from "../verify.ts";
import { manifestName, packageUrl, repository } from "./addresses.ts";

const identities = { "darwin-aarch64": "dev.ownmcp.desktop", "windows-x86_64": "OwnMCP", "linux-x86_64": "ownmcp" } as const satisfies Record<Target, string>;
const endings = { dmg: ".dmg", app: ".app.tar.gz", nsis: "-setup.exe", deb: ".deb" } as const satisfies Record<Kind, string>;
const reason = "The files are published without this signature. Each app reads the signed release metadata.";
const absent = { _tag: "Absent", reason } as const;

const bindingOf = (payload: Payload): Pick<Build, "bridges" | "binding"> => {
  const [member] = [...payload.keys()].filter((name) => lockName.test(name));
  const entry = member === undefined ? undefined : payload.get(member);
  if (member === undefined || entry?.type !== "file") return { bridges: [], binding: { _tag: "Absent", reason: "The package has no bridge." } };
  const decoded = decodeLock(Buffer.from(entry.bytes).toString("utf8"));
  if (Result.isFailure(decoded)) throw new Error(`${member} is no bridge lock: ${decoded.failure.message}`);
  const [first, ...more] = decoded.success.mappings.map(({ library: _library, placements: _placements, ...mapping }) => ({ ...mapping, member: path.posix.join(path.posix.dirname(member), mapping.member) }));
  if (first === undefined) throw new Error(`${member} names no bridge.`);
  return { bridges: [first, ...more].map(({ id }) => id), binding: { _tag: "Bound", lock: { member, sha256: sha256(entry.bytes) }, mappings: [first, ...more] } };
};

const buildIdOf = (payload: Payload, target: Target, run: string) => {
  const markers = new Set([...payload].flatMap(([name, entry]) => (entry.type === "file" && /(?:^|\/)ownmcp-engine(?:\.exe)?$/u.test(name) ? (latin1(entry.bytes).match(markerPattern) ?? []) : [])));
  const id = [...markers].find((marker) => marker.startsWith(`ownmcp-build:${target}:`))?.split(":")[2] ?? "";
  if (markers.size !== 1 || !id.startsWith(`run-${run}.attempt-`)) throw new Error(`The engine for ${target} has the build IDs ${[...markers].join(", ") || "none"}, and this is the run ${run}.`);
  return id;
};

export type Candidate = { readonly files: string; readonly version: string; readonly commit: string; readonly run: string; readonly tools?: Tools };

export const candidate = async ({ files, version, commit, run, tools = production }: Candidate) => {
  const names = await readdir(files);
  const payloads = payloadsOf(tools);
  const buildOf = async (target: Target): Promise<Build> => {
    const packages = await Promise.all(
      kindsOf[target].map(async (kind) => {
        const [file, ...others] = names.filter((name) => name.endsWith(endings[kind]));
        if (file === undefined || others.length > 0) throw new Error(`The build has ${others.length === 0 ? "no" : "more than one"} ${kind}.`);
        const bytes = new Uint8Array(await readFile(path.join(files, file)));
        return { bytes, artifact: { kind, file, url: packageUrl(version, file), length: bytes.byteLength, sha256: sha256(bytes), signatures: { native: absent, notary: absent, detached: absent } } };
      }),
    );
    const [{ bytes, artifact } = { bytes: undefined, artifact: undefined }, ...rest] = packages;
    if (artifact === undefined) throw new Error(`${target} has no package.`);
    const payload = payloads[artifact.kind](path.join(files, artifact.file), bytes);
    const inventory = [...payload].flatMap(([member, entry]) => (entry.type === "file" ? [{ member, ...(target === "windows-x86_64" ? {} : { mode: octalMode(entry.mode) as "0644" | "0755" }) }] : []));
    const [first, ...more] = inventory;
    if (first === undefined) throw new Error(`${artifact.file} is empty.`);
    return { target, buildId: buildIdOf(payload, target, run), identity: identities[target], inventory: [first, ...more], ...bindingOf(payload), artifacts: [artifact, ...rest.map((other) => other.artifact)] };
  };
  const [first, ...more] = await Promise.all(targets.map(buildOf));
  if (first === undefined) throw new Error("The release has no target.");
  const manifest: Manifest = { format: "ownmcp-release-manifest@1", product: repository, component: "desktop", version, tag: `v${version}`, commit, updaterKey: absent, feed: absent, builds: [first, ...more] };
  const file = path.join(path.dirname(path.resolve(files)), manifestName);
  await writeFile(file, `${JSON.stringify(manifest, null, 2)}\n`);
  const problems = await verify(files, file, tools);
  if (problems.length === 0) await rename(file, path.join(files, manifestName));
  return problems;
};

if (import.meta.main) {
  const [files, version, commit, run, ...rest] = process.argv.slice(2);
  if (files === undefined || version === undefined || commit === undefined || run === undefined || rest.length > 0) {
    console.error("Usage: bun release/updates/candidate.ts <folder with the packages> <version> <commit> <run that built them>");
    process.exit(2);
  }
  const problems = await candidate({ files, version, commit, run });
  for (const problem of problems) console.error(`::error::${problem}`);
  process.exitCode = problems.length === 0 ? 0 : 1;
}
