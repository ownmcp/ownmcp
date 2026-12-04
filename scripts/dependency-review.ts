export type Ecosystem = "npm" | "crates.io";

export type Package = { readonly ecosystem: Ecosystem; readonly name: string; readonly version: string };

export type Resolution = { readonly kind: "external"; readonly package: Package } | { readonly kind: "workspace" } | { readonly kind: "unread"; readonly source: string };

export type Lock = ReadonlyMap<string, Resolution>;

export type Placement = { readonly lock: string; readonly key: string; readonly resolution: Resolution };

export type Advisory = { readonly id: string; readonly severity: string | undefined; readonly informational: string | undefined };

export type Sources = {
  readonly publishedAt: (pkg: Package) => Promise<Date | undefined>;
  readonly advisories: (packages: readonly Package[]) => Promise<ReadonlyMap<string, readonly Advisory[]>>;
};

export const lockFiles = { bun: "bun.lock", cargo: "apps/desktop/Cargo.lock" } as const;

export const releaseAgeMs = 72 * 60 * 60 * 1000;

const crates = "registry+https://github.com/rust-lang/crates.io-index";

export const packageId = ({ ecosystem, name, version }: Package) => `${ecosystem}:${name}@${version}`;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const unreadFormat = (file: string) => new Error(`${file} has a format this review cannot read.`);

const npmResolution = (spec: unknown, registry: unknown): Resolution => {
  if (typeof spec !== "string") return { kind: "unread", source: String(spec) };
  const at = spec.lastIndexOf("@");
  const [name, version] = [spec.slice(0, at), spec.slice(at + 1)];
  if (at <= 0) return { kind: "unread", source: spec };
  if (version.startsWith("workspace:")) return { kind: "workspace" };
  if (registry !== "" || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/.test(version)) return { kind: "unread", source: spec };
  return { kind: "external", package: { ecosystem: "npm", name, version } };
};

export const readBunLock = (text: string): Lock => {
  const lock: unknown = Bun.JSONC.parse(text);
  if (!isObject(lock) || lock.lockfileVersion !== 2 || !isObject(lock.packages)) throw unreadFormat(lockFiles.bun);
  return new Map(
    Object.entries(lock.packages).map(([key, value]) => {
      if (!Array.isArray(value)) throw unreadFormat(lockFiles.bun);
      return [key, npmResolution(value[0], value[1] ?? "")];
    }),
  );
};

export const readCargoLock = (text: string): Lock => {
  const lock: unknown = Bun.TOML.parse(text);
  if (!isObject(lock) || lock.version !== 4 || !Array.isArray(lock.package)) throw unreadFormat(lockFiles.cargo);
  return new Map(
    lock.package.map((entry: unknown): [string, Resolution] => {
      if (!isObject(entry) || typeof entry.name !== "string" || typeof entry.version !== "string") throw unreadFormat(lockFiles.cargo);
      const key = `${entry.name}@${entry.version}`;
      if (entry.source === undefined) return [key, { kind: "workspace" }];
      if (entry.source !== crates) return [key, { kind: "unread", source: String(entry.source) }];
      return [key, { kind: "external", package: { ecosystem: "crates.io", name: entry.name, version: entry.version } }];
    }),
  );
};

const same = (left: Resolution, right: Resolution) => JSON.stringify(left) === JSON.stringify(right);

const differsFrom =
  (other: Lock) =>
  ([key, resolution]: readonly [string, Resolution]) => {
    const before = other.get(key);
    return before === undefined || !same(before, resolution);
  };

const placed = (lock: string) => ([key, resolution]: readonly [string, Resolution]): Placement => ({ lock, key, resolution });

export const changedPlacements = (file: string, base: Lock, head: Lock) => ({
  introduced: [...head].filter(differsFrom(base)).map(placed(file)),
  replaced: [...base].filter(differsFrom(head)).map(placed(file)),
});

const unique = (packages: readonly Package[]) => [...new Map(packages.map((pkg) => [packageId(pkg), pkg])).values()];

const high = (advisories: readonly Advisory[]) => advisories.filter(({ severity, informational }) => informational === undefined && (severity === undefined || severity === "HIGH" || severity === "CRITICAL"));

const notices = (packages: readonly Package[], found: ReadonlyMap<string, readonly Advisory[]>) =>
  packages.flatMap((pkg) => (found.get(packageId(pkg)) ?? []).flatMap(({ id, informational }) => (informational === undefined ? [] : [`${packageId(pkg)} has the notice ${id} (${informational}).`])));

const advisoryFailures = (packages: readonly Package[], found: ReadonlyMap<string, readonly Advisory[]>) =>
  packages.flatMap((pkg) => {
    const advisories = found.get(packageId(pkg));
    if (advisories === undefined) return [`OSV gave no result for ${packageId(pkg)}.`];
    const blocking = high(advisories);
    return blocking.length === 0 ? [] : [`${packageId(pkg)} has the advisory ${blocking.map(({ id, severity }) => `${id} (${severity ?? "no severity"})`).join(", ")}.`];
  });

export type Verdict = { readonly failures: readonly string[]; readonly records: readonly string[] };

export const review = async (placements: readonly Placement[], decidedAt: Date, sources: Sources): Promise<Verdict> => {
  const cutoff = new Date(decidedAt.getTime() - releaseAgeMs);
  const unread = placements.flatMap(({ lock, key, resolution }) => (resolution.kind === "unread" ? [`${lock} places ${key} from ${resolution.source}, which this review cannot read.`] : []));
  const packages = unique(placements.flatMap(({ resolution }) => (resolution.kind === "external" ? [resolution.package] : [])));
  const ages = await Promise.all(
    packages
      .filter(({ ecosystem }) => ecosystem === "npm")
      .map(async (pkg) => {
        const published = await sources.publishedAt(pkg);
        if (published === undefined || Number.isNaN(published.getTime())) return [`${packageId(pkg)} has no valid publication time in the registry.`];
        return published > cutoff ? [`${packageId(pkg)} was published at ${published.toISOString()}, after the cutoff ${cutoff.toISOString()}.`] : [];
      }),
  );
  const advisories = packages.length === 0 ? new Map<string, readonly Advisory[]>() : await sources.advisories(packages);
  return {
    failures: [...unread, ...ages.flat(), ...advisoryFailures(packages, advisories)],
    records: [`Decision ${decidedAt.toISOString()}, cutoff ${cutoff.toISOString()}.`, `${placements.length} changed placements, ${packages.length} new external versions, all checked against OSV.`, ...notices(packages, advisories)],
  };
};

export const audit = async (locks: readonly Lock[], sources: Sources): Promise<Verdict> => {
  const packages = unique(locks.flatMap((lock) => [...lock.values()].flatMap((resolution) => (resolution.kind === "external" ? [resolution.package] : []))));
  const found = await sources.advisories(packages);
  return { failures: advisoryFailures(packages, found), records: [`${packages.length} external versions checked against OSV.`, ...notices(packages, found)] };
};

const json = async (response: Response): Promise<unknown> => {
  if (!response.ok) throw new Error(`${response.url} answered ${response.status}.`);
  return response.json();
};

export const liveSources: Sources = {
  publishedAt: async ({ name, version }) => {
    const document = await json(await fetch(`https://registry.npmjs.org/${name.replace("/", "%2f")}`));
    const time = isObject(document) && isObject(document.time) ? document.time[version] : undefined;
    return typeof time === "string" ? new Date(time) : undefined;
  },
  advisories: async (packages) => {
    const found = new Map<string, Advisory[]>();
    for (let start = 0; start < packages.length; start += 1000) {
      const batch = packages.slice(start, start + 1000);
      const answer = await json(
        await fetch("https://api.osv.dev/v1/querybatch", {
          method: "POST",
          body: JSON.stringify({ queries: batch.map(({ ecosystem, name, version }) => ({ package: { ecosystem, name }, version })) }),
        }),
      );
      const results = isObject(answer) && Array.isArray(answer.results) ? answer.results : [];
      if (results.length !== batch.length) throw new Error("OSV answered with a different number of results.");
      for (const [index, result] of results.entries()) {
        const vulns = isObject(result) && Array.isArray(result.vulns) ? result.vulns : [];
        const details = await Promise.all(vulns.map(async (vuln: unknown) => json(await fetch(`https://api.osv.dev/v1/vulns/${isObject(vuln) ? String(vuln.id) : ""}`))));
        const labels = new Map(details.flatMap((detail) => (isObject(detail) && isObject(detail.database_specific) && typeof detail.database_specific.severity === "string" ? [[String(detail.id), detail.database_specific.severity] as const] : [])));
        const pkg = batch[index];
        if (pkg === undefined) continue;
        found.set(
          packageId(pkg),
          details.map((detail) => {
            const id = isObject(detail) ? String(detail.id) : "unknown";
            const aliases = isObject(detail) && Array.isArray(detail.aliases) ? detail.aliases.map(String) : [];
            const affected = isObject(detail) && Array.isArray(detail.affected) ? detail.affected : [];
            const informational = affected.flatMap((entry: unknown) => (isObject(entry) && isObject(entry.database_specific) && typeof entry.database_specific.informational === "string" ? [entry.database_specific.informational] : []))[0];
            return { id, severity: labels.get(id) ?? aliases.map((alias) => labels.get(alias)).find((label) => label !== undefined), informational };
          }),
        );
      }
    }
    return found;
  },
};

const readLocks = async (show: (file: string) => Promise<string | undefined>) => {
  const [bun, cargo] = await Promise.all([show(lockFiles.bun), show(lockFiles.cargo)]);
  return { bun: bun === undefined ? new Map() : readBunLock(bun), cargo: cargo === undefined ? new Map() : readCargoLock(cargo) };
};

const atRevision = (revision: string) => async (file: string) => {
  const shown = Bun.spawnSync(["git", "show", `${revision}:${file}`]);
  return shown.exitCode === 0 ? shown.stdout.toString() : undefined;
};

const inWorkingTree = async (file: string) => {
  const handle = Bun.file(file);
  return (await handle.exists()) ? handle.text() : undefined;
};

if (import.meta.main) {
  const [mode, base] = Bun.argv.slice(2);
  const head = await readLocks(inWorkingTree);
  const verdict =
    mode === "audit"
      ? await audit([head.bun, head.cargo], liveSources)
      : await (async () => {
          if (base === undefined) throw new Error("Name the base revision: bun scripts/dependency-review.ts review <base>.");
          const before = await readLocks(atRevision(base));
          const changes = [changedPlacements(lockFiles.bun, before.bun, head.bun), changedPlacements(lockFiles.cargo, before.cargo, head.cargo)];
          const verdict = await review(changes.flatMap(({ introduced }) => introduced), new Date(), liveSources);
          const replaced = changes.reduce((count, { replaced }) => count + replaced.length, 0);
          return { ...verdict, records: [`Base ${base}.`, ...verdict.records, `${replaced} replaced placements.`] };
        })();
  for (const record of verdict.records) console.log(record);
  for (const failure of verdict.failures) console.error(`::error::${failure}`);
  process.exitCode = verdict.failures.length === 0 ? 0 : 1;
}
