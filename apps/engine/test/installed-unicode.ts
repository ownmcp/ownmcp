import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Schema } from "effect";
import { type Environment, onFinish, row, run, scratch, script, verdict } from "./harness.ts";
import { icuFreeImage, shown, type Target, targets } from "./installed-targets.ts";

const Recorded = Schema.Struct({ sha256: Schema.String, data: Schema.String });

const Check = Schema.Struct({ name: Schema.Literal("conformance"), check: Schema.String, total: Schema.Number, failed: Schema.Number });

const Info = Schema.Struct({
  name: Schema.Literal("unicode"),
  info: Schema.Struct({ library: Schema.String, data: Schema.String, librarySha256: Schema.String, dataSha256: Schema.String, versions: Schema.Struct({ icu: Schema.String, unicode: Schema.String, data: Schema.String }) }),
});

const Unavailable = Schema.Struct({ name: Schema.Literal("unicode"), unavailable: Schema.Struct({ reason: Schema.Literal("Absent"), path: Schema.String }) });

const totals: Readonly<Record<string, number>> = { graphemes: 853, normalization: 20_171, unlisted: 1_094_910, offsets: 10, boundaries: 40_342 };

const digestOf = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

const same = (left: string, right: string) =>
  process.platform === "win32" ? path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase() : path.resolve(left) === path.resolve(right);

const environment = (extra: Environment = {}): Environment => ({
  ...Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => (value === undefined ? [] : [[key, value]]))),
  OWNMCP_PROBE: "1",
  ...extra,
});

const members = (target: Target) =>
  target.tree
    .flatMap((entry) => (fs.statSync(entry, { throwIfNoEntry: false })?.isDirectory() ? fs.readdirSync(entry, { recursive: true, encoding: "utf8" }).map((name) => path.join(entry, name)) : [entry]))
    .filter((file) => /ownmcp-icu|icudt\d+[lb]\.dat$/u.test(path.basename(file)));

const reports = (stdout: string) => stdout.split(/\r?\n/u).flatMap((line) => (line.startsWith("{") ? [JSON.parse(line) as unknown] : []));

const probe = async (command: readonly string[], options: { readonly cwd?: string; readonly env?: Environment } = {}) => {
  const ran = await run(command, { env: environment(options.env), cwd: options.cwd ?? scratch("unrelated"), timeoutMs: 300_000 });
  return { ran, reports: reports(ran.stdout) };
};

const conforming = (target: Target, record: typeof Recorded.Type, outcome: Awaited<ReturnType<typeof probe>>) => {
  const info = outcome.reports.flatMap((report) => (Schema.is(Info)(report) ? [report.info] : []))[0];
  const checks = outcome.reports.flatMap((report) => (Schema.is(Check)(report) ? [report] : []));
  const passed =
    outcome.ran.exitCode === 0 &&
    info !== undefined &&
    same(info.library, target.unicode.library) &&
    same(info.data, target.unicode.data) &&
    info.librarySha256 === record.sha256 &&
    info.dataSha256 === record.data &&
    info.versions.icu === "79.1" &&
    info.versions.unicode === "18.0" &&
    info.versions.data === "79.1" &&
    checks.length === Object.keys(totals).length &&
    checks.every((check) => check.failed === 0 && check.total === totals[check.check]);
  return verdict(passed, `${shown(outcome.ran)}, reports ${JSON.stringify(outcome.reports)}`);
};

const decoys = () => {
  const directory = scratch("unicode-decoy");
  for (const name of ["libownmcp-icu.so", "libownmcp-icu.dylib", "ownmcp-icu.dll", "icudt79l.dat"]) fs.writeFileSync(path.join(directory, name), "not ICU");
  const icuData = path.join(directory, "icu-data");
  for (const folder of [path.join(icuData, "icudt79l", "brkitr"), path.join(icuData, "brkitr")]) {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "char.brk"), "not break rules");
  }
  return { cwd: directory, env: { PATH: `${directory}${path.delimiter}${process.env["PATH"] ?? ""}`, ICU_DATA: icuData, ICU_DATA_DIR: icuData } };
};

const withoutHostIcu = async (target: Target, deb: string, fixtures: string) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ownmcp-trixie-"));
  const extracted = await run(["dpkg-deb", "-x", deb, root]);
  if (extracted.exitCode !== 0) return verdict(false, `the DEB does not extract: ${shown(extracted)}`);
  const ran = await run(
    ["docker", "run", "--rm", "-e", "OWNMCP_PROBE=1", "-v", `${root}:/package:ro`, "-v", `${path.resolve(fixtures)}:/fixtures:ro`, icuFreeImage, "sh", "-c", "ls /usr/lib/x86_64-linux-gnu | grep -c icu || true; /package/usr/bin/ownmcp-engine probe unicode /fixtures"],
    { timeoutMs: 600_000 },
  );
  const [hostIcu = "", ...rest] = ran.stdout.split(/\r?\n/u);
  const checks = reports(rest.join("\n")).flatMap((report) => (Schema.is(Check)(report) ? [report] : []));
  const info = reports(rest.join("\n")).flatMap((report) => (Schema.is(Info)(report) ? [report.info] : []))[0];
  const passed = ran.exitCode === 0 && hostIcu.trim() === "0" && info?.library === "/package/usr/lib/ownmcp/libownmcp-icu.so" && checks.length === Object.keys(totals).length && checks.every((check) => check.failed === 0 && check.total === totals[check.check]);
  return verdict(passed, `host ICU files ${hostIcu.trim()}, ${shown(ran)}, checks ${JSON.stringify(checks)}, library ${info?.library}, member ${target.unicode.library}`);
};

const positive = async (target: Target, record: typeof Recorded.Type, fixtures: string, bundle: string) => {
  await row("unicode: the package installs the ICU library and its data once each, at their fixed member paths, with the recorded digests", async () => {
    const found = members(target);
    const library = fs.existsSync(target.unicode.library) ? digestOf(target.unicode.library) : "absent";
    const data = fs.existsSync(target.unicode.data) ? digestOf(target.unicode.data) : "absent";
    const placed = found.length === 2 && found.some((file) => same(file, target.unicode.library)) && found.some((file) => same(file, target.unicode.data));
    return verdict(placed && library === record.sha256 && data === record.data, `members ${JSON.stringify(found)}, library ${library}, data ${data}, recorded ${record.sha256} ${record.data}`);
  });
  await row("unicode: the installed engine passes 853 grapheme vectors, 20,171 normalization rows, 1,094,910 unlisted scalars, the offset corpus and the grapheme boundaries of 40,342 normalization texts with ICU 79.1, Unicode 18.0 and data 79.1", async () =>
    conforming(target, record, await probe([target.engine, "probe", "unicode", fixtures])),
  );
  await row("unicode: decoy libraries and data in the working directory, on PATH and in ICU_DATA leave the loaded members and every result unchanged", async () =>
    conforming(target, record, await probe([target.engine, "probe", "unicode", fixtures], decoys())),
  );
  if (process.platform === "linux") {
    const deb = fs.readdirSync(path.join(bundle, "deb")).find((name) => name.endsWith(".deb")) ?? "";
    await row("unicode: the engine extracted from the DEB passes the same suite on Debian trixie-slim, which has no ICU", () => withoutHostIcu(target, path.join(bundle, "deb", deb), fixtures));
  }
};

const negative = async (target: Target, fixtures: string) => {
  await row("negative: the package installs neither the ICU library nor its data", async () => {
    const found = members(target);
    return verdict(found.length === 0, `members ${JSON.stringify(found)}`);
  });
  await row("negative: the engine reports the Unicode service absent, typed, at the fixed library path, while decoys sit in the working directory, on PATH and in ICU_DATA", async () => {
    const outcome = await probe([target.engine, "probe", "unicode", fixtures], decoys());
    const refusal = outcome.reports.find((report) => Schema.is(Unavailable)(report));
    const checks = outcome.reports.filter((report) => Schema.is(Check)(report));
    const passed = outcome.ran.exitCode !== 0 && refusal !== undefined && Schema.is(Unavailable)(refusal) && same(refusal.unavailable.path, target.unicode.library) && checks.length === 0;
    return verdict(passed, `${shown(outcome.ran)}, reports ${JSON.stringify(outcome.reports)}`);
  });
};

await script(async () => {
  if (process.env.CI !== "true") throw new Error("The harness installs and removes the native package, so it runs only on a disposable CI runner (CI=true).");
  const [mode, bundle = "apps/desktop/target/release/bundle", fixtures = "packages/icu/test", record] = process.argv.slice(2);
  if (!(mode === "negative" || (mode === "positive" && record !== undefined))) throw new Error("usage: bun installed-unicode.ts positive <bundle> <fixtures> <build-record.json> | negative <bundle> <fixtures>");
  const factory = targets[process.platform];
  if (factory === undefined) throw new Error(`No installed target exists for ${process.platform}.`);
  const target = await factory(path.resolve(bundle));
  onFinish(async () => {
    await target.remove();
  });
  const installed = await target.install();
  if (installed.exitCode !== 0) throw new Error(`The install failed: ${shown(installed)}`);
  if (mode === "negative") await negative(target, path.resolve(fixtures));
  else if (record !== undefined) await positive(target, Schema.decodeUnknownSync(Recorded)(JSON.parse(fs.readFileSync(record, "utf8"))), path.resolve(fixtures), path.resolve(bundle));
});
