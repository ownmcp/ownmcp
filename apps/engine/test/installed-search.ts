import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Schema } from "effect";
import { type Environment, onFinish, type Outcome, row, run, scratch, script, verdict } from "./harness.ts";
import { type Ran, shown, type Target, targets } from "./installed-targets.ts";

const Recorded = Schema.Struct({ sha256: Schema.String, data: Schema.String });

const Versions = Schema.Struct({ icu: Schema.String, unicode: Schema.String, data: Schema.String, dataSha256: Schema.String });
type Versions = typeof Versions.Type;

const Generation = Schema.Struct({ slot: Schema.String, state: Schema.String, icu: Schema.String, unicode: Schema.String, data: Schema.String, dataSha256: Schema.String, cursor: Schema.NullOr(Schema.Number) });
type Generation = typeof Generation.Type;

const Report = Schema.Struct({
  name: Schema.Literal("search"),
  step: Schema.String,
  info: Schema.Struct({ library: Schema.String, data: Schema.String, librarySha256: Schema.String, dataSha256: Schema.String, versions: Schema.Struct({ icu: Schema.String, unicode: Schema.String, data: Schema.String }) }),
  loaded: Versions,
  active: Schema.NullOr(Schema.Union([Schema.Struct({ slot: Schema.String }), Schema.Struct({ unavailable: Schema.String })])),
  generations: Schema.Array(Generation),
  counts: Schema.Struct({ entities: Schema.Number, textsA: Schema.Number, textsB: Schema.Number, dirtyA: Schema.Number, dirtyB: Schema.Number }),
  digests: Schema.Struct({ a: Schema.String, b: Schema.String }),
  settled: Schema.optional(Schema.String),
  found: Schema.optional(Schema.Array(Generation)),
  corpus: Schema.optional(Schema.Struct({ total: Schema.Number, failed: Schema.Array(Schema.Number), slots: Schema.Array(Schema.String) })),
});
type Report = typeof Report.Type;

const Halting = Schema.Struct({ name: Schema.Literal("search"), step: Schema.Literal("rebuild"), halting: Schema.String });

const queries = 27;
const liveBodies = 13;

type Probed = { readonly ran: Ran; readonly report: Report | undefined; readonly halting: string | undefined; readonly lines: string };

type Probe = (store: string, step: string, halt?: string) => Promise<Probed>;

type Expected = { readonly library: string; readonly data: string; readonly librarySha256: string; readonly dataSha256: string };

const digestOf = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

const samePath = (left: string, right: string) =>
  process.platform === "win32" ? path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase() : path.resolve(left) === path.resolve(right);

const sameVersions = (left: Versions, right: Versions) => left.icu === right.icu && left.unicode === right.unicode && left.data === right.data && left.dataSha256 === right.dataSha256;

const parsed = (ran: Ran): Probed => {
  const lines = ran.stdout.split(/\r?\n/u).flatMap((line) => (line.startsWith("{") ? [JSON.parse(line) as unknown] : []));
  return {
    ran,
    report: lines.flatMap((line) => (Schema.is(Report)(line) ? [line] : []))[0],
    halting: lines.flatMap((line) => (Schema.is(Halting)(line) ? [line.halting] : []))[0],
    lines: `${shown(ran)}, stdout ${JSON.stringify(ran.stdout.trim().slice(-1_200))}`,
  };
};

const decoys = (root: string) => {
  const directory = path.join(root, "decoy");
  fs.mkdirSync(directory, { recursive: true });
  for (const name of ["libownmcp-icu.so", "libownmcp-icu.dylib", "ownmcp-icu.dll", "icudt79l.dat"]) fs.writeFileSync(path.join(directory, name), "not ICU");
  const icuData = path.join(directory, "icu-data");
  for (const folder of [path.join(icuData, "icudt79l", "brkitr"), path.join(icuData, "brkitr")]) {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "char.brk"), "not break rules");
  }
  return { directory, icuData };
};

const hostProbe = (engine: string, corpus: string, work: string): Probe => {
  const decoy = decoys(work);
  const env: Environment = {
    ...Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => (value === undefined ? [] : [[key, value]]))),
    OWNMCP_PROBE: "1",
    PATH: `${decoy.directory}${path.delimiter}${process.env["PATH"] ?? ""}`,
    ICU_DATA: decoy.icuData,
    ICU_DATA_DIR: decoy.icuData,
  };
  return async (store, step, halt) =>
    parsed(await run([engine, "probe", "search", corpus, path.join(work, store), step, ...(halt === undefined ? [] : [`--halt=${halt}`])], { env, cwd: decoy.directory, timeoutMs: 300_000 }));
};

const containerProbe = (root: string, corpus: string, work: string): Probe => {
  decoys(work);
  const fixtures = path.dirname(path.resolve(corpus));
  return async (store, step, halt) =>
    parsed(
      await run(
        [
          "docker",
          "run",
          "--rm",
          "--init",
          "-e",
          "OWNMCP_PROBE=1",
          "-e",
          "RUNNER_TEMP=/work",
          "-e",
          "PATH=/work/decoy:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
          "-e",
          "ICU_DATA=/work/decoy/icu-data",
          "-e",
          "ICU_DATA_DIR=/work/decoy/icu-data",
          "-w",
          "/work/decoy",
          "-v",
          `${root}:/package:ro`,
          "-v",
          `${fixtures}:/fixtures:ro`,
          "-v",
          `${work}:/work`,
          "debian:trixie-slim",
          "/package/usr/bin/ownmcp-engine",
          "probe",
          "search",
          `/fixtures/${path.basename(corpus)}`,
          `/work/${store}`,
          step,
          ...(halt === undefined ? [] : [`--halt=${halt}`]),
        ],
        { timeoutMs: 600_000 },
      ),
    );
};

const validatedOnly = (generations: ReadonlyArray<Generation>, loaded: Versions) => {
  const validated = generations.filter(({ state }) => state === "validated");
  return validated.length === 1 && validated[0] !== undefined && sameVersions(validated[0], loaded) ? validated[0].slot : undefined;
};

const corpusPassed = (report: Report | undefined) => report?.corpus !== undefined && report.corpus.total === queries && report.corpus.failed.length === 0;

const slotOf = (report: Report | undefined) => (report?.active !== null && report?.active !== undefined && "slot" in report.active ? report.active.slot : undefined);

const reasonOf = (report: Report | undefined) => (report?.active !== null && report?.active !== undefined && "unavailable" in report.active ? report.active.unavailable : undefined);

const steps = async (probe: Probe, store: string, names: ReadonlyArray<string>) => {
  const results: Probed[] = [];
  for (const name of names) {
    const result = await probe(store, name);
    results.push(result);
    if (result.ran.exitCode !== 0 || result.report === undefined) break;
  }
  return results;
};

const failedStep = (results: ReadonlyArray<Probed>) => results.find((result) => result.ran.exitCode !== 0 || result.report === undefined);

const cells = async (label: string, probe: Probe, work: string, expected: Expected) => {
  const store = (name: string) => {
    fs.mkdirSync(path.join(work, name), { recursive: true });
    return name;
  };
  const shipped = store("shipped");
  let populated: Probed | undefined;
  await row(`${label} cell 1: the engine loads the shipped ICU library and data alone, with the installed member digests and ICU 79.1, Unicode 18.0 and data 79.1, while decoys sit in the working directory, on PATH and in ICU_DATA`, async () => {
    populated = await probe(shipped, "populate");
    const info = populated.report?.info;
    const passed =
      populated.ran.exitCode === 0 &&
      info !== undefined &&
      samePath(info.library, expected.library) &&
      samePath(info.data, expected.data) &&
      info.librarySha256 === expected.librarySha256 &&
      info.dataSha256 === expected.dataSha256 &&
      info.versions.icu === "79.1" &&
      info.versions.unicode === "18.0" &&
      info.versions.data === "79.1";
    return verdict(passed, `info ${JSON.stringify(info)}, expected ${JSON.stringify(expected)}, ${populated.lines}`);
  });
  await row(`${label} cell 2: a populated encrypted store under the loaded data version serves its validated slot without a rebuild, and the corpus passes`, async () => {
    const checked = await probe(shipped, "check");
    const report = checked.report;
    const passed =
      populated?.report !== undefined &&
      checked.ran.exitCode === 0 &&
      report !== undefined &&
      report.settled === "current" &&
      slotOf(report) === "a" &&
      report.generations.length === 1 &&
      validatedOnly(report.generations, report.loaded) === "a" &&
      report.counts.entities === liveBodies &&
      report.counts.textsA === liveBodies &&
      corpusPassed(report);
    return verdict(passed, `generations ${JSON.stringify(report?.generations)}, counts ${JSON.stringify(report?.counts)}, corpus ${JSON.stringify(report?.corpus)}, settled ${report?.settled}, ${checked.lines}`);
  });
  const aged = store("aged");
  await row(`${label} cell 3: a store whose slot records data version 79.0 rebuilds into the free slot at the next open, and the corpus passes`, async () => {
    const results = await steps(probe, aged, ["populate", "age-generation", "check"]);
    const failed = failedStep(results);
    const [, agedReport, checked] = results.map(({ report }) => report);
    const passed =
      failed === undefined &&
      agedReport?.generations.some(({ slot, state, data }) => slot === "a" && state === "validated" && data === "79.0") === true &&
      checked !== undefined &&
      checked.settled === "rebuilt" &&
      slotOf(checked) === "b" &&
      validatedOnly(checked.generations, checked.loaded) === "b" &&
      checked.counts.textsB === checked.counts.entities &&
      corpusPassed(checked);
    return verdict(passed, `aged ${JSON.stringify(agedReport?.generations)}, checked ${JSON.stringify(checked?.generations)}, counts ${JSON.stringify(checked?.counts)}, corpus ${JSON.stringify(checked?.corpus)}, ${(failed ?? results.at(-1))?.lines}`);
  });
  for (const [point, before] of [
    ["before C*", { a: "validated", b: "building" }],
    ["C*", { a: "building", b: "validated" }],
  ] as const) {
    await row(`${label} cell 4: a rebuild killed ${point === "C*" ? "right after" : "right before"} C* restarts to exactly one validated slot under the loaded versions, with no hit lost and no duplicate`, async () => {
      const name = store(point === "C*" ? "after-commit" : "before-commit");
      const prepared = await steps(probe, name, ["populate", "age-generation"]);
      const killed = await probe(name, "rebuild", point);
      const restarted = await probe(name, "restart-check");
      const report = restarted.report;
      const found = report?.found ?? [];
      const passed =
        failedStep(prepared) === undefined &&
        killed.ran.exitCode !== 0 &&
        killed.halting === point &&
        killed.report === undefined &&
        found.find(({ slot }) => slot === "a")?.state === before.a &&
        found.find(({ slot }) => slot === "b")?.state === before.b &&
        restarted.ran.exitCode === 0 &&
        report !== undefined &&
        validatedOnly(report.generations, report.loaded) === "b" &&
        report.counts.textsB === report.counts.entities &&
        report.counts.entities === liveBodies &&
        corpusPassed(report);
      return verdict(passed, `killed ${killed.lines}, found ${JSON.stringify(found)}, generations ${JSON.stringify(report?.generations)}, counts ${JSON.stringify(report?.counts)}, corpus ${JSON.stringify(report?.corpus)}, ${restarted.lines}`);
    });
  }
  await row(`${label} cell 5: a planted posting drift fails the new slot before C*, search answers GenerationFailed, and the prior slot stays byte-equal by table digest across a restart`, async () => {
    const name = store("failed");
    const results = await steps(probe, name, ["populate", "age-generation", "fail-validation", "restart-check"]);
    const failed = failedStep(results);
    const [, agedReport, failing, restarted] = results.map(({ report }) => report);
    const prior = agedReport?.digests.a;
    const passed =
      failed === undefined &&
      prior !== undefined &&
      failing?.settled === "failed" &&
      reasonOf(failing) === "GenerationFailed" &&
      failing.digests.a === prior &&
      failing.generations.some(({ slot, state, data }) => slot === "a" && state === "validated" && data === "79.0") &&
      failing.generations.some(({ slot, state }) => slot === "b" && state === "failed") &&
      restarted?.settled === "failed" &&
      reasonOf(restarted) === "GenerationFailed" &&
      restarted.digests.a === prior;
    return verdict(passed, `prior ${prior}, failing ${JSON.stringify(failing?.generations)} ${failing?.digests.a} ${JSON.stringify(failing?.active)}, restarted ${restarted?.digests.a} ${JSON.stringify(restarted?.active)}, ${(failed ?? results.at(-1))?.lines}`);
  });
  await row(`${label} cell 6: after a restart one generation is validated, and every corpus lookup reads that one slot`, async () => {
    const restarted = await probe(aged, "restart-check");
    const report = restarted.report;
    const passed = restarted.ran.exitCode === 0 && report !== undefined && validatedOnly(report.generations, report.loaded) === "b" && report.corpus?.slots.length === 1 && report.corpus.slots[0] === "b" && corpusPassed(report);
    return verdict(passed, `generations ${JSON.stringify(report?.generations)}, corpus ${JSON.stringify(report?.corpus)}, ${restarted.lines}`);
  });
};

const withoutHostIcu = async (deb: string): Promise<{ readonly root: string; readonly outcome: Outcome }> => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ownmcp-trixie-search-"));
  const extracted = await run(["dpkg-deb", "-x", deb, root]);
  if (extracted.exitCode !== 0) return { root, outcome: verdict(false, `the DEB does not extract: ${shown(extracted)}`) };
  const listed = await run(["docker", "run", "--rm", "debian:trixie-slim", "sh", "-c", "ls /usr/lib/x86_64-linux-gnu | grep -c icu || true"], { timeoutMs: 600_000 });
  return { root, outcome: verdict(listed.exitCode === 0 && listed.stdout.trim() === "0", `host ICU files ${listed.stdout.trim()}, ${shown(listed)}`) };
};

await script(async () => {
  if (process.env.CI !== "true") throw new Error("The harness installs and removes the native package, so it runs only on a disposable CI runner (CI=true).");
  const [bundle, corpus, record] = process.argv.slice(2);
  if (bundle === undefined || corpus === undefined || record === undefined) throw new Error("usage: bun installed-search.ts <bundle> <search-corpus.json> <icu-build-record.json>");
  const factory = targets[process.platform];
  if (factory === undefined) throw new Error(`No installed target exists for ${process.platform}.`);
  const target: Target = await factory(path.resolve(bundle));
  onFinish(async () => {
    await target.remove();
  });
  const installed = await target.install();
  if (installed.exitCode !== 0) throw new Error(`The install failed: ${shown(installed)}`);
  const recorded = Schema.decodeUnknownSync(Recorded)(JSON.parse(fs.readFileSync(record, "utf8")));
  const members = { library: digestOf(target.unicode.library), data: digestOf(target.unicode.data) };
  await row("search: the installed ICU members carry the recorded digests", async () =>
    verdict(members.library === recorded.sha256 && members.data === recorded.data, `members ${JSON.stringify(members)}, recorded ${recorded.sha256} ${recorded.data}`),
  );
  const expected = { library: target.unicode.library, data: target.unicode.data, librarySha256: members.library, dataSha256: members.data };
  const work = scratch("search");
  await cells(process.platform, hostProbe(target.engine, path.resolve(corpus), work), work, expected);
  if (process.platform === "linux") {
    const deb = fs.readdirSync(path.join(bundle, "deb")).find((name) => name.endsWith(".deb")) ?? "";
    const { root, outcome } = await withoutHostIcu(path.join(bundle, "deb", deb));
    await row("search trixie: Debian trixie-slim has no ICU library", async () => outcome);
    const container = scratch("search-trixie");
    fs.chmodSync(container, 0o777);
    await cells("trixie", containerProbe(root, path.resolve(corpus), container), container, { ...expected, library: "/package/usr/lib/ownmcp/libownmcp-icu.so", data: "/package/usr/lib/ownmcp/icudt79l.dat" });
  }
});
