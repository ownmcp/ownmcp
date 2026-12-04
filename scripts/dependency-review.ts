export type Ecosystem = "npm" | "crates.io";

export type Package = { readonly ecosystem: Ecosystem; readonly name: string; readonly version: string };

export type Resolution =
  | { readonly kind: "external"; readonly package: Package; readonly integrity: string }
  | { readonly kind: "workspace" }
  | { readonly kind: "unread"; readonly source: string };

export type Entry = { readonly resolution: Resolution; readonly raw: string };

export type Lock = ReadonlyMap<string, Entry>;

export type LockPair = { readonly file: string; readonly base: Lock | undefined; readonly head: Lock | undefined };

export type LockAtHead = { readonly file: string; readonly lock: Lock | undefined };

export type Advisory = { readonly id: string; readonly severity: string | undefined; readonly informational: string | undefined };

export type Published = { readonly time: Date | undefined; readonly integrity: string | undefined };

export type Sources = {
  readonly registry: (pkg: Package) => Promise<Published>;
  readonly advisories: (packages: readonly Package[]) => Promise<ReadonlyMap<string, readonly Advisory[]>>;
};

export type Verdict = { readonly failures: readonly string[]; readonly records: readonly string[] };

export const lockFiles = { bun: "bun.lock", cargo: "apps/desktop/Cargo.lock" } as const;

export const releaseAgeMs = 72 * 60 * 60 * 1000;

const crates = "registry+https://github.com/rust-lang/crates.io-index";

const identifier = "(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)";

const semver = new RegExp(`^(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)(?:-${identifier}(?:\\.${identifier})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`);

const crateName = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

const npmName = /^(?=.{1,214}$)(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;

const passingSeverities = new Set(["LOW", "MODERATE", "MEDIUM"]);

export const packageId = ({ ecosystem, name, version }: Package) => `${ecosystem}:${name}@${version}`;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const unreadFormat = (file: string, detail = "a format this review cannot read") => new Error(`${file} has ${detail}.`);

const identity = (resolution: Resolution | undefined) => {
  if (resolution === undefined) return "absent";
  if (resolution.kind === "external") return packageId(resolution.package);
  return resolution.kind === "workspace" ? "workspace" : `unread ${resolution.source}`;
};

const npmResolution = (value: readonly unknown[], workspaces: ReadonlyMap<string, string>): Resolution => {
  const [spec, registry = "", , integrity] = value;
  if (typeof spec !== "string") return { kind: "unread", source: String(spec) };
  const at = spec.lastIndexOf("@");
  const [name, version] = [spec.slice(0, at), spec.slice(at + 1)];
  if (at <= 0 || !npmName.test(name)) return { kind: "unread", source: spec };
  if (version.startsWith("workspace:")) return value.length === 1 && workspaces.get(version.slice("workspace:".length)) === name ? { kind: "workspace" } : { kind: "unread", source: spec };
  if (registry !== "" || !semver.test(version) || typeof integrity !== "string" || integrity === "") return { kind: "unread", source: spec };
  return { kind: "external", package: { ecosystem: "npm", name, version }, integrity };
};

export const readBunLock = (text: string): Lock => {
  const lock: unknown = Bun.JSONC.parse(text);
  if (!isObject(lock) || lock.lockfileVersion !== 2 || !isObject(lock.packages) || !isObject(lock.workspaces)) throw unreadFormat(lockFiles.bun);
  const workspaces = new Map(Object.entries(lock.workspaces).flatMap(([path, workspace]) => (path !== "" && isObject(workspace) && typeof workspace.name === "string" ? [[path, workspace.name] as const] : [])));
  return new Map(
    Object.entries(lock.packages).map(([key, value]) => {
      if (!Array.isArray(value)) throw unreadFormat(lockFiles.bun);
      return [key, { resolution: npmResolution(value, workspaces), raw: JSON.stringify(value) }];
    }),
  );
};

const crateResolution = (entry: Record<string, unknown>, name: string, version: string): Resolution => {
  if (entry.source === undefined) return { kind: "workspace" };
  if (entry.source !== crates || typeof entry.checksum !== "string" || entry.checksum === "") return { kind: "unread", source: String(entry.source) };
  return { kind: "external", package: { ecosystem: "crates.io", name, version }, integrity: entry.checksum };
};

export const readCargoLock = (text: string): Lock => {
  const lock: unknown = Bun.TOML.parse(text);
  if (!isObject(lock) || lock.version !== 4 || !Array.isArray(lock.package)) throw unreadFormat(lockFiles.cargo);
  const entries = new Map<string, Entry>();
  for (const entry of lock.package) {
    if (!isObject(entry) || typeof entry.name !== "string" || !crateName.test(entry.name) || typeof entry.version !== "string" || !semver.test(entry.version)) throw unreadFormat(lockFiles.cargo, "a package without a valid name and version");
    const key = entry.source === undefined || entry.source === crates ? `${entry.name}@${entry.version}` : `${entry.name}@${entry.version} from ${String(entry.source)}`;
    if (entries.has(key)) throw unreadFormat(lockFiles.cargo, `the package ${key} twice`);
    entries.set(key, { resolution: crateResolution(entry, entry.name, entry.version), raw: JSON.stringify(entry) });
  }
  return entries;
};

export type Change = { readonly lock: string; readonly key: string; readonly before: Resolution | undefined; readonly after: Resolution | undefined };

export const changedEntries = (file: string, base: Lock, head: Lock): Change[] =>
  [...new Set([...base.keys(), ...head.keys()])]
    .sort()
    .filter((key) => base.get(key)?.raw !== head.get(key)?.raw)
    .map((key) => ({ lock: file, key, before: base.get(key)?.resolution, after: head.get(key)?.resolution }));

const externals = (resolutions: readonly (Resolution | undefined)[]) => resolutions.flatMap((resolution) => (resolution?.kind === "external" ? [resolution] : []));

const unique = (packages: readonly Package[]) => [...new Map(packages.map((pkg) => [packageId(pkg), pkg])).values()];

const blocking = (advisories: readonly Advisory[]) => advisories.filter(({ severity, informational }) => !(informational !== undefined && severity === undefined) && !passingSeverities.has(severity?.toUpperCase() ?? ""));

const describe = (advisories: readonly Advisory[]) => advisories.map(({ id, severity, informational }) => `${id} (${[severity, informational].filter((part) => part !== undefined).join(", ") || "no severity"})`).join(", ");

const checkAdvisories = (packages: readonly Package[], found: ReadonlyMap<string, readonly Advisory[]>) =>
  packages.map((pkg) => {
    const advisories = found.get(packageId(pkg));
    if (advisories === undefined) return { pkg, failure: `OSV gave no result for ${packageId(pkg)}.`, receipt: "OSV gave no result" };
    const failing = blocking(advisories);
    return {
      pkg,
      failure: failing.length === 0 ? undefined : `${packageId(pkg)} has the advisory ${describe(failing)}.`,
      receipt: advisories.length === 0 ? "OSV lists no advisory" : `OSV lists ${describe(advisories)}`,
    };
  });

const unreadFailures = (lock: string, entries: readonly (readonly [string, Resolution | undefined])[]) =>
  entries.flatMap(([key, resolution]) => (resolution?.kind === "unread" ? [`${lock} places ${key.includes(resolution.source) ? key : `${key} from ${resolution.source}`}, which this review cannot read.`] : []));

const checkRegistry = async (resolution: Extract<Resolution, { kind: "external" }>, known: ReadonlySet<string>, cutoff: Date, sources: Sources) => {
  const id = packageId(resolution.package);
  if (resolution.package.ecosystem !== "npm") return { failures: [], receipt: "crates.io checksum recorded" };
  const published = await sources.registry(resolution.package);
  const failures: string[] = [];
  if (published.integrity === undefined) failures.push(`${id} has no integrity in the registry.`);
  else if (published.integrity !== resolution.integrity) failures.push(`${id} has the integrity ${resolution.integrity} in the lock and ${published.integrity} in the registry.`);
  if (known.has(id)) return { failures, receipt: "already locked at the base, integrity checked" };
  if (published.time === undefined || Number.isNaN(published.time.getTime())) failures.push(`${id} has no valid publication time in the registry.`);
  else if (published.time > cutoff) failures.push(`${id} was published at ${published.time.toISOString()}, after the cutoff ${cutoff.toISOString()}.`);
  return { failures, receipt: `published ${published.time?.toISOString() ?? "at no valid time"}, integrity checked` };
};

export const review = async (pairs: readonly LockPair[], decidedAt: Date, sources: Sources): Promise<Verdict> => {
  const cutoff = new Date(decidedAt.getTime() - releaseAgeMs);
  const missing = pairs.flatMap(({ file, head }) => (head === undefined ? [`${file} is missing at the head.`] : []));
  const changes = pairs.flatMap(({ file, base, head }) => (head === undefined ? [] : changedEntries(file, base ?? new Map(), head)));
  const unread = pairs.flatMap(({ file, head }) => unreadFailures(file, [...(head ?? new Map<string, Entry>())].map(([key, { resolution }]) => [key, resolution] as const)));
  const known = new Set(pairs.flatMap(({ base }) => externals([...(base ?? new Map<string, Entry>()).values()].map(({ resolution }) => resolution)).map(({ package: pkg }) => packageId(pkg))));
  const admitted = [...new Map(externals(changes.map(({ after }) => after)).map((resolution) => [`${packageId(resolution.package)} ${resolution.integrity}`, resolution])).values()];
  const registry = await Promise.all(admitted.map(async (resolution) => ({ resolution, ...(await checkRegistry(resolution, known, cutoff, sources)) })));
  const packages = unique(admitted.map(({ package: pkg }) => pkg));
  const advisories = checkAdvisories(packages, packages.length === 0 ? new Map() : await sources.advisories(packages));
  return {
    failures: [...missing, ...unread, ...registry.flatMap(({ failures }) => failures), ...advisories.flatMap(({ failure }) => (failure === undefined ? [] : [failure]))],
    records: [
      `Decision ${decidedAt.toISOString()}, cutoff ${cutoff.toISOString()}.`,
      ...pairs.flatMap(({ file, base }) => (base === undefined ? [`${file} is new at the head, so every entry counts as introduced.`] : [])),
      `${changes.length} changed entries, ${packages.length} admitted external versions.`,
      ...changes.map(({ lock, key, before, after }) => `${lock} ${key}: ${identity(before)} -> ${identity(after)}`),
      ...registry.map(({ resolution, receipt }) => `${packageId(resolution.package)} ${resolution.integrity}: ${receipt}.`),
      ...advisories.map(({ pkg, receipt }) => `${packageId(pkg)}: ${receipt}.`),
    ],
  };
};

export const audit = async (locks: readonly LockAtHead[], sources: Sources): Promise<Verdict> => {
  const missing = locks.flatMap(({ file, lock }) => (lock === undefined ? [`${file} is missing.`] : []));
  const read = locks.flatMap(({ file, lock }) => (lock === undefined ? [] : [{ file, entries: [...lock].map(([key, { resolution }]) => [key, resolution] as const) }]));
  const packages = unique(read.flatMap(({ entries }) => externals(entries.map(([, resolution]) => resolution)).map(({ package: pkg }) => pkg)));
  const advisories = checkAdvisories(packages, await sources.advisories(packages));
  return {
    failures: [...missing, ...read.flatMap(({ file, entries }) => unreadFailures(file, entries)), ...advisories.flatMap(({ failure }) => (failure === undefined ? [] : [failure]))],
    records: [
      ...read.map(({ file, entries }) => `${file}: ${entries.length} entries, ${externals(entries.map(([, resolution]) => resolution)).length} external.`),
      `${packages.length} external versions checked against OSV.`,
      ...advisories.map(({ pkg, receipt }) => `${packageId(pkg)}: ${receipt}.`),
    ],
  };
};

const json = async (response: Response): Promise<unknown> => {
  if (!response.ok) throw new Error(`${response.url} answered ${response.status}.`);
  return response.json();
};

const malformed = (what: string) => new Error(`OSV answered ${what}.`);

export const readQueryBatch = (answer: unknown, size: number): readonly (readonly string[])[] => {
  const results = isObject(answer) ? answer.results : undefined;
  if (!Array.isArray(results) || results.length !== size) throw malformed(`a batch without ${size} results`);
  return results.map((result: unknown, index) => {
    if (!isObject(result)) throw malformed(`result ${index} without an object`);
    if ("next_page_token" in result) throw malformed(`result ${index} with a further page`);
    if (result.vulns === undefined) return [];
    if (!Array.isArray(result.vulns)) throw malformed(`result ${index} with vulns that are not a list`);
    return result.vulns.map((vuln: unknown) => {
      if (!isObject(vuln) || typeof vuln.id !== "string" || vuln.id === "") throw malformed(`result ${index} with a vulnerability without an id`);
      return vuln.id;
    });
  });
};

const notices = new Set(["unmaintained", "unsound", "notice"]);

const rated = (value: Record<string, unknown>) => "severity" in value && !(Array.isArray(value.severity) && value.severity.length === 0);

const noticeFor = (pkg: Package, detail: Record<string, unknown>, affected: readonly unknown[]) => {
  const matching = affected.filter((entry) => isObject(entry) && isObject(entry.package) && entry.package.ecosystem === pkg.ecosystem && entry.package.name === pkg.name);
  if (rated(detail) || affected.some((entry) => isObject(entry) && rated(entry))) return undefined;
  const kinds = new Set(matching.map((entry) => (isObject(entry) && isObject(entry.database_specific) ? entry.database_specific.informational : undefined)));
  const [kind] = kinds;
  return kinds.size === 1 && typeof kind === "string" && notices.has(kind) ? kind : undefined;
};

export const readAdvisories = (pkg: Package, ids: readonly string[], details: readonly unknown[]): readonly Advisory[] => {
  if (details.length !== ids.length) throw malformed(`${details.length} vulnerability records for ${ids.length} ids`);
  const records = details.map((detail, index) => {
    if (!isObject(detail) || detail.id !== ids[index]) throw malformed(`a vulnerability record that is not ${ids[index] ?? "requested"}`);
    return detail;
  });
  const labels = new Map(
    records.flatMap((detail) => {
      if (!isObject(detail.database_specific) || !("severity" in detail.database_specific)) return [];
      const { severity } = detail.database_specific;
      if (typeof severity !== "string" || severity === "") throw malformed(`${String(detail.id)} with a severity label that is not text`);
      return [[String(detail.id), severity] as const];
    }),
  );
  return records.map((detail) => {
    const id = String(detail.id);
    const aliases = Array.isArray(detail.aliases) ? detail.aliases.map(String) : [];
    const affected = Array.isArray(detail.affected) ? detail.affected : [];
    const severity = labels.get(id) ?? aliases.map((alias) => labels.get(alias)).find((label) => label !== undefined);
    return { id, severity, informational: severity === undefined ? noticeFor(pkg, detail, affected) : undefined };
  });
};

export const liveSources: Sources = {
  registry: async ({ name, version }) => {
    const document = await json(await fetch(`https://registry.npmjs.org/${name.replace("/", "%2f")}`));
    const time = isObject(document) && isObject(document.time) ? document.time[version] : undefined;
    const manifest = isObject(document) && isObject(document.versions) ? document.versions[version] : undefined;
    const integrity = isObject(manifest) && isObject(manifest.dist) ? manifest.dist.integrity : undefined;
    return { time: typeof time === "string" ? new Date(time) : undefined, integrity: typeof integrity === "string" ? integrity : undefined };
  },
  advisories: async (packages) => {
    const found = new Map<string, readonly Advisory[]>();
    for (let start = 0; start < packages.length; start += 1000) {
      const batch = packages.slice(start, start + 1000);
      const answer = await json(
        await fetch("https://api.osv.dev/v1/querybatch", {
          method: "POST",
          body: JSON.stringify({ queries: batch.map(({ ecosystem, name, version }) => ({ package: { ecosystem, name }, version })) }),
        }),
      );
      const ids = readQueryBatch(answer, batch.length);
      for (const [index, pkg] of batch.entries()) {
        const requested = ids[index] ?? [];
        const details = await Promise.all(requested.map(async (id) => json(await fetch(`https://api.osv.dev/v1/vulns/${encodeURIComponent(id)}`))));
        found.set(packageId(pkg), readAdvisories(pkg, requested, details));
      }
    }
    return found;
  },
};

const readLock = (file: string, text: string | undefined) => {
  if (text === undefined) return undefined;
  return file === lockFiles.bun ? readBunLock(text) : readCargoLock(text);
};

const atRevision = (checkout: string, revision: string) => (file: string) => {
  const shown = Bun.spawnSync(["git", "-C", checkout, "show", `${revision}:${file}`]);
  return Promise.resolve(shown.exitCode === 0 ? shown.stdout.toString() : undefined);
};

const inWorkingTree = (checkout: string) => async (file: string) => {
  const handle = Bun.file(`${checkout}/${file}`);
  return (await handle.exists()) ? handle.text() : undefined;
};

const readAll = (show: (file: string) => Promise<string | undefined>) => Promise.all(Object.values(lockFiles).map(async (file) => ({ file, lock: readLock(file, await show(file)) })));

const usage = "Run bun dependency-review.ts review <base> [<checkout>] or bun dependency-review.ts audit [<checkout>].";

const run = async (args: readonly string[]): Promise<Verdict> => {
  const [mode, ...rest] = args;
  if (mode === "audit" && rest.length <= 1) return audit(await readAll(inWorkingTree(rest[0] ?? ".")), liveSources);
  const [base, checkout = "."] = rest;
  if (mode !== "review" || base === undefined || rest.length > 2) throw new Error(usage);
  if (Bun.spawnSync(["git", "-C", checkout, "cat-file", "-e", `${base}^{commit}`]).exitCode !== 0) throw new Error(`The base revision ${base} is not in ${checkout}.`);
  const [head, before] = await Promise.all([readAll(inWorkingTree(checkout)), readAll(atRevision(checkout, base))]);
  const verdict = await review(
    head.map(({ file, lock }) => ({ file, base: before.find((entry) => entry.file === file)?.lock, head: lock })),
    new Date(),
    liveSources,
  );
  return { ...verdict, records: [`Base ${base}, checkout ${checkout}.`, ...verdict.records] };
};

if (import.meta.main) {
  const verdict = await run(Bun.argv.slice(2)).catch((error: unknown): Verdict => ({ failures: [error instanceof Error ? error.message : String(error)], records: [] }));
  for (const record of verdict.records) console.log(record);
  for (const failure of verdict.failures) console.error(`::error::${failure}`);
  process.exitCode = verdict.failures.length === 0 ? 0 : 1;
}
