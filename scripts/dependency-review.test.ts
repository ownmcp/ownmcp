import { describe, expect, test } from "bun:test";
import { type Advisory, audit, changedEntries, readAdvisories, readQueryBatch, type Lock, type Package, packageId, type Published, readBunLock, readCargoLock, releaseAgeMs, review, type Sources } from "./dependency-review.ts";

const workspaces = { "": { name: "ownmcp" }, "packages/actions": { name: "@ownmcp.dev/actions" } };

const bunLock = (packages: Record<string, readonly unknown[]>) =>
  `{\n  "lockfileVersion": 2,\n  "configVersion": 1,\n  "workspaces": ${JSON.stringify(workspaces)},\n  "packages": ${JSON.stringify(packages, null, 2).replace(/\n}$/, ",\n}")},\n}\n`;

const eslint = ["eslint@10.16.0", "", { dependencies: { "cross-spawn": "^7.0.6" } }, "sha512-Xu3P"];
const npm = (name: string, version: string, integrity = `sha512-${version}`) => [`${name}@${version}`, "", {}, integrity];
const spawn = (version: string, integrity = `sha512-${version}`) => [`cross-spawn@${version}`, "", { dependencies: { "path-key": "^3.1.0" } }, integrity];

const cargoLock = (packages: string) => `version = 4\n\n${packages}`;
const crate = (name: string, version: string, source = 'source = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "aa11"') => `[[package]]\nname = "${name}"\nversion = "${version}"\n${source}\n\n`;

const decidedAt = new Date("2026-12-04T12:00:00.000Z");
const cutoff = new Date(decidedAt.getTime() - releaseAgeMs);

const published = (time: Date | undefined, version: string): Published => ({ time, integrity: `sha512-${version}` });

const sources = (registry: Readonly<Record<string, Published>>, advisories: Readonly<Record<string, readonly Advisory[]>> = {}, answered = true) => {
  const lookups: string[] = [];
  const fake: Sources = {
    registry: async (pkg) => {
      lookups.push(packageId(pkg));
      return registry[packageId(pkg)] ?? { time: undefined, integrity: undefined };
    },
    advisories: async (packages: readonly Package[]) => new Map(packages.flatMap((pkg) => (answered || packageId(pkg) in advisories ? [[packageId(pkg), advisories[packageId(pkg)] ?? []] as const] : []))),
  };
  return { fake, lookups };
};

const bun = (packages: Record<string, readonly unknown[]>) => readBunLock(bunLock(packages));
const pair = (base: Lock | undefined, head: Lock | undefined) => [{ file: "bun.lock", base, head }];
const resolutions = (lock: Lock) => Object.fromEntries([...lock].map(([key, { resolution }]) => [key, resolution]));

describe("reading the locks", () => {
  test("tells external, workspace and unread entries of bun.lock apart", () => {
    const lock = bun({
      eslint,
      "@ownmcp.dev/actions": ["@ownmcp.dev/actions@workspace:packages/actions"],
      fork: ["fork@github:someone/fork#0a1b2c3", {}, "someone-fork-0a1b2c3"],
      mirrored: ["mirrored@1.0.0", "https://npm.example.com/", {}, "sha512-AA"],
      bare: ["bare@1.0.0", "", {}],
      spaced: ["bad name@1.0.0", "", {}, "sha512-AA"],
      upper: ["Upper@1.0.0", "", {}, "sha512-AA"],
      "@scope/ok": ["@scope/ok@1.0.0", "", {}, "sha512-AA"],
      targetless: ["targetless@workspace:"],
      elsewhere: ["@ownmcp.dev/other@workspace:packages/actions"],
      undeclared: ["@ownmcp.dev/core@workspace:packages/core"],
    });
    expect(resolutions(lock)).toEqual({
      eslint: { kind: "external", package: { ecosystem: "npm", name: "eslint", version: "10.16.0" }, integrity: "sha512-Xu3P" },
      "@ownmcp.dev/actions": { kind: "workspace" },
      fork: { kind: "unread", source: "fork@github:someone/fork#0a1b2c3" },
      mirrored: { kind: "unread", source: "mirrored@1.0.0" },
      bare: { kind: "unread", source: "bare@1.0.0" },
      spaced: { kind: "unread", source: "bad name@1.0.0" },
      upper: { kind: "unread", source: "Upper@1.0.0" },
      "@scope/ok": { kind: "external", package: { ecosystem: "npm", name: "@scope/ok", version: "1.0.0" }, integrity: "sha512-AA" },
      targetless: { kind: "unread", source: "targetless@workspace:" },
      elsewhere: { kind: "unread", source: "@ownmcp.dev/other@workspace:packages/actions" },
      undeclared: { kind: "unread", source: "@ownmcp.dev/core@workspace:packages/core" },
    });
    expect(() => readBunLock('{ "lockfileVersion": 2, "packages": {} }')).toThrow("bun.lock has a format this review cannot read.");
  });

  test("keeps one crate version from two sources apart and tells registry, workspace and git crates apart", () => {
    const git = 'source = "git+https://github.com/someone/same?rev=0a1b#0a1b2c3d"';
    const lock = readCargoLock(cargoLock(crate("same", "1.0.0", git) + crate("same", "1.0.0") + crate("ownmcp", "0.1.0", "")));
    expect(resolutions(lock)).toEqual({
      "same@1.0.0 from git+https://github.com/someone/same?rev=0a1b#0a1b2c3d": { kind: "unread", source: "git+https://github.com/someone/same?rev=0a1b#0a1b2c3d" },
      "same@1.0.0": { kind: "external", package: { ecosystem: "crates.io", name: "same", version: "1.0.0" }, integrity: "aa11" },
      "ownmcp@0.1.0": { kind: "workspace" },
    });
  });

  test("refuses a lock format it does not know, a crate without a valid version and a crate listed twice", () => {
    expect(() => readCargoLock("version = 3\n")).toThrow("apps/desktop/Cargo.lock has a format this review cannot read.");
    expect(() => readBunLock('{ "lockfileVersion": 1, "packages": {} }')).toThrow("bun.lock has a format this review cannot read.");
    expect(() => readCargoLock(cargoLock(crate("empty", "")))).toThrow("apps/desktop/Cargo.lock has a package without a valid name and version.");
    expect(() => readCargoLock(cargoLock(crate("", "1.0.0")))).toThrow("apps/desktop/Cargo.lock has a package without a valid name and version.");
    expect(() => readCargoLock(cargoLock(crate("twice", "1.0.0") + crate("twice", "1.0.0")))).toThrow("apps/desktop/Cargo.lock has the package twice@1.0.0 twice.");
    for (const [name, version] of [[" ", "1.0.0"], ["test", "1.0.0-.."], ["test", "01.0.0"], ["test", "1.0.0-01"], ["9lives", "1.0.0"]] as const) {
      expect(() => readCargoLock(cargoLock(crate(name, version)))).toThrow("apps/desktop/Cargo.lock has a package without a valid name and version.");
    }
    expect(resolutions(readCargoLock(cargoLock(crate("windows_x86_64-msvc", "0.52.6-rc.1+build.5"))))).toEqual({
      "windows_x86_64-msvc@0.52.6-rc.1+build.5": { kind: "external", package: { ecosystem: "crates.io", name: "windows_x86_64-msvc", version: "0.52.6-rc.1+build.5" }, integrity: "aa11" },
    });
  });
});

describe("the review of changed entries", () => {
  test("lists a moved version and a changed integrity, and leaves unchanged entries out", () => {
    const changes = changedEntries("bun.lock", bun({ eslint, "cross-spawn": spawn("7.0.6"), "path-key": npm("path-key", "3.1.1") }), bun({ eslint, "cross-spawn": spawn("7.1.2"), "path-key": npm("path-key", "3.1.1", "sha512-other") }));
    expect(changes.map(({ key, before, after }) => [key, before?.kind === "external" && before.package.version, after?.kind === "external" && after.package.version])).toEqual([
      ["cross-spawn", "7.0.6", "7.1.2"],
      ["path-key", "3.1.1", "3.1.1"],
    ]);
  });

  test("passes a version published at the cutoff and fails one published a millisecond later", async () => {
    const head = bun({ eslint, "cross-spawn": spawn("7.1.2"), "eslint/cross-spawn": spawn("7.1.1") });
    const late = new Date(cutoff.getTime() + 1);
    const { fake } = sources({ "npm:cross-spawn@7.1.2": published(cutoff, "7.1.2"), "npm:cross-spawn@7.1.1": published(late, "7.1.1") });
    expect((await review(pair(bun({ eslint }), head), decidedAt, fake)).failures).toEqual([`npm:cross-spawn@7.1.1 was published at ${late.toISOString()}, after the cutoff ${cutoff.toISOString()}.`]);
  });

  test("looks up one version once for two placements and names both placements and the receipt", async () => {
    const { fake, lookups } = sources({ "npm:cross-spawn@7.1.2": published(cutoff, "7.1.2") });
    const verdict = await review(pair(bun({}), bun({ "cross-spawn": spawn("7.1.2"), "eslint/cross-spawn": spawn("7.1.2") })), decidedAt, fake);
    expect({ failures: verdict.failures, lookups }).toEqual({ failures: [], lookups: ["npm:cross-spawn@7.1.2"] });
    expect(verdict.records).toEqual(
      expect.arrayContaining([
        "bun.lock cross-spawn: absent -> npm:cross-spawn@7.1.2",
        "bun.lock eslint/cross-spawn: absent -> npm:cross-spawn@7.1.2",
        `npm:cross-spawn@7.1.2 sha512-7.1.2: published ${cutoff.toISOString()}, integrity checked.`,
        "npm:cross-spawn@7.1.2: OSV lists no advisory.",
      ]),
    );
  });

  test("fails a missing publication time, an unread source, a missing OSV result and an integrity the registry does not hold", async () => {
    const head = bun({ "cross-spawn": spawn("7.1.2"), "path-key": npm("path-key", "3.1.1"), fork: ["fork@github:someone/fork#0a1b2c3", {}, "x"] });
    const { fake } = sources({ "npm:path-key@3.1.1": { time: cutoff, integrity: "sha512-registry" } }, { "npm:path-key@3.1.1": [] }, false);
    expect((await review(pair(bun({}), head), decidedAt, fake)).failures).toEqual([
      "bun.lock places fork from fork@github:someone/fork#0a1b2c3, which this review cannot read.",
      "npm:cross-spawn@7.1.2 has no integrity in the registry.",
      "npm:cross-spawn@7.1.2 has no valid publication time in the registry.",
      "npm:path-key@3.1.1 has the integrity sha512-3.1.1 in the lock and sha512-registry in the registry.",
      "OSV gave no result for npm:cross-spawn@7.1.2.",
    ]);
  });

  test("checks the integrity of a version already at the base without its release age", async () => {
    const { fake } = sources({ "npm:cross-spawn@7.1.2": { time: new Date(decidedAt), integrity: "sha512-changed" } });
    const verdict = await review(pair(bun({ "cross-spawn": spawn("7.1.2") }), bun({ "cross-spawn": spawn("7.1.2", "sha512-changed") })), decidedAt, fake);
    expect(verdict.failures).toEqual([]);
    expect(verdict.records).toContain("npm:cross-spawn@7.1.2 sha512-changed: already locked at the base, integrity checked.");
  });

  test("fails an unread entry that the head shares with the base", async () => {
    const fork = ["fork@github:example/repo#deadbeef", {}, "x"];
    const { fake } = sources({});
    expect((await review(pair(bun({ eslint, fork }), bun({ eslint, fork })), decidedAt, fake)).failures).toEqual(["bun.lock places fork from fork@github:example/repo#deadbeef, which this review cannot read."]);
  });

  test("fails when the head has no lock", async () => {
    const { fake } = sources({});
    expect((await review(pair(bun({ eslint }), undefined), decidedAt, fake)).failures).toEqual(["bun.lock is missing at the head."]);
  });

  test("fails a high, critical, unrated or unknown severity in any case and passes a low or moderate one", async () => {
    const head = bun({ "cross-spawn": spawn("7.0.6"), eslint: npm("eslint", "10.16.0") });
    const { fake } = sources(
      { "npm:cross-spawn@7.0.6": published(cutoff, "7.0.6"), "npm:eslint@10.16.0": published(cutoff, "10.16.0") },
      {
        "npm:cross-spawn@7.0.6": [
          { id: "GHSA-lower", severity: "critical", informational: undefined },
          { id: "GHSA-high", severity: "HIGH", informational: undefined },
          { id: "GHSA-low", severity: "low", informational: undefined },
          { id: "GHSA-moderate", severity: "MODERATE", informational: undefined },
        ],
        "npm:eslint@10.16.0": [
          { id: "RUSTSEC-unrated", severity: undefined, informational: undefined },
          { id: "GHSA-odd", severity: "severe", informational: undefined },
          { id: "RUSTSEC-old", severity: undefined, informational: "unmaintained" },
        ],
      },
    );
    const verdict = await review(pair(bun({}), head), decidedAt, fake);
    expect(verdict.failures).toEqual(["npm:cross-spawn@7.0.6 has the advisory GHSA-lower (critical), GHSA-high (HIGH).", "npm:eslint@10.16.0 has the advisory RUSTSEC-unrated (no severity), GHSA-odd (severe)."]);
    expect(verdict.records).toContain("npm:eslint@10.16.0: OSV lists RUSTSEC-unrated (no severity), GHSA-odd (severe), RUSTSEC-old (unmaintained).");
  });
});

describe("the OSV answer", () => {
  test("reads a missing vulns field and an empty list as no advisory, and the ids of a list", () => {
    expect(readQueryBatch({ results: [{}, { vulns: [] }, { vulns: [{ id: "GHSA-1", modified: "2026-01-01" }] }] }, 3)).toEqual([[], [], ["GHSA-1"]]);
  });

  test("refuses a result that is not an object, vulns that are not a list, an entry without an id, a further page and a wrong count", () => {
    expect(() => readQueryBatch({ results: ["clean"] }, 1)).toThrow("OSV answered result 0 without an object.");
    expect(() => readQueryBatch({ results: [{ vulns: "not an array" }] }, 1)).toThrow("OSV answered result 0 with vulns that are not a list.");
    expect(() => readQueryBatch({ results: [{ vulns: [{}] }] }, 1)).toThrow("OSV answered result 0 with a vulnerability without an id.");
    expect(() => readQueryBatch({ results: [{ vulns: [], next_page_token: "x" }] }, 1)).toThrow("OSV answered result 0 with a further page.");
    expect(() => readQueryBatch({ results: [] }, 1)).toThrow("OSV answered a batch without 1 results.");
  });

  const glib: Package = { ecosystem: "crates.io", name: "glib", version: "0.18.5" };
  const notice = (name: string, informational: string) => ({ package: { ecosystem: "crates.io", name }, database_specific: { informational } });

  test("takes the severity from an alias, keeps the notice of the queried package and refuses a record that is not the requested one", () => {
    const details = [
      { id: "GHSA-a", database_specific: { severity: "HIGH" } },
      { id: "RUSTSEC-b", aliases: ["GHSA-a"], affected: [notice("glib", "unsound")] },
      { id: "RUSTSEC-c", affected: [notice("other", "unmaintained"), { package: { ecosystem: "crates.io", name: "glib" }, database_specific: { informational: "" } }] },
    ];
    expect(readAdvisories(glib, ["GHSA-a", "RUSTSEC-b", "RUSTSEC-c"], details)).toEqual([
      { id: "GHSA-a", severity: "HIGH", informational: undefined },
      { id: "RUSTSEC-b", severity: "HIGH", informational: undefined },
      { id: "RUSTSEC-c", severity: undefined, informational: undefined },
    ]);
    expect(() => readAdvisories(glib, ["GHSA-a"], [{ summary: "no id" }])).toThrow("OSV answered a vulnerability record that is not GHSA-a.");
    expect(() => readAdvisories(glib, ["GHSA-high"], [{ id: "GHSA-other", database_specific: { severity: "LOW" } }])).toThrow("OSV answered a vulnerability record that is not GHSA-high.");
    expect(() => readAdvisories(glib, ["GHSA-high"], [{ id: "", database_specific: { severity: "LOW" } }])).toThrow("OSV answered a vulnerability record that is not GHSA-high.");
    expect(() => readAdvisories(glib, ["GHSA-a", "GHSA-b"], [{ id: "GHSA-a" }])).toThrow("OSV answered 1 vulnerability records for 2 ids.");
    expect(() => readAdvisories(glib, ["RUSTSEC-a"], [{ id: "RUSTSEC-a", database_specific: { severity: 9 }, affected: [notice("glib", "unsound")] }])).toThrow("OSV answered RUSTSEC-a with a severity label that is not text.");
  });

  test("passes only a known notice that every entry of the queried package carries without any severity", async () => {
    const critical = [{ type: "CVSS_V3", score: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H" }];
    const unsound = notice("glib", "unsound");
    const records = {
      "RUSTSEC-blank": [notice("glib", " ")],
      "RUSTSEC-unknown": [notice("glib", "not-a-known-notice")],
      "RUSTSEC-mixed": [{ package: { ecosystem: "crates.io", name: "glib" }, versions: ["0.18.5"] }, { ...unsound, versions: ["0.17.0"] }],
      "RUSTSEC-entry-cvss": [{ ...unsound, severity: critical }],
    };
    const ids = [...Object.keys(records), "RUSTSEC-cvss", "RUSTSEC-old"];
    const advisories = readAdvisories(glib, ids, [
      ...Object.entries(records).map(([id, affected]) => ({ id, affected })),
      { id: "RUSTSEC-cvss", severity: critical, affected: [unsound] },
      { id: "RUSTSEC-old", affected: [notice("glib", "unmaintained"), notice("other", "unsound")] },
    ]);
    const { fake } = sources({}, { "crates.io:glib@0.18.5": advisories });
    const failure = "crates.io:glib@0.18.5 has the advisory RUSTSEC-blank (no severity), RUSTSEC-unknown (no severity), RUSTSEC-mixed (no severity), RUSTSEC-entry-cvss (no severity), RUSTSEC-cvss (no severity).";
    const file = "apps/desktop/Cargo.lock";
    expect((await audit([{ file, lock: readCargoLock(cargoLock(crate("glib", "0.18.5"))) }], fake)).failures).toEqual([failure]);
    expect((await review([{ file, base: readCargoLock(cargoLock(crate("glib", "0.18.4"))), head: readCargoLock(cargoLock(crate("glib", "0.18.5"))) }], decidedAt, fake)).failures).toEqual([failure]);
  });

  test("blocks a high advisory with a notice of the queried package, and passes a notice without a severity", async () => {
    const cargo = readCargoLock(cargoLock(crate("glib", "0.18.5")));
    const advisories = readAdvisories(glib, ["RUSTSEC-high", "RUSTSEC-old"], [
      { id: "RUSTSEC-high", database_specific: { severity: "HIGH" }, affected: [notice("glib", "unsound")] },
      { id: "RUSTSEC-old", affected: [notice("glib", "unmaintained")] },
    ]);
    const { fake } = sources({}, { "crates.io:glib@0.18.5": advisories });
    expect((await audit([{ file: "apps/desktop/Cargo.lock", lock: cargo }], fake)).failures).toEqual(["crates.io:glib@0.18.5 has the advisory RUSTSEC-high (HIGH)."]);
  });
});

describe("the audit of the whole lock", () => {
  test("finds a new advisory on an unchanged version", async () => {
    const { fake } = sources({}, { "npm:cross-spawn@7.0.6": [{ id: "GHSA-ghv9-86vm-4v8m", severity: "CRITICAL", informational: undefined }] });
    const verdict = await audit([{ file: "bun.lock", lock: bun({ eslint, "cross-spawn": spawn("7.0.6") }) }], fake);
    expect(verdict.failures).toEqual(["npm:cross-spawn@7.0.6 has the advisory GHSA-ghv9-86vm-4v8m (CRITICAL)."]);
    expect(verdict.records).toEqual(expect.arrayContaining(["npm:eslint@10.16.0: OSV lists no advisory.", "npm:cross-spawn@7.0.6: OSV lists GHSA-ghv9-86vm-4v8m (CRITICAL)."]));
  });

  test("fails a missing lock, an unread entry and a version without an OSV result", async () => {
    const git = 'source = "git+https://github.com/unknown/fork#deadbeef"';
    const cargo = readCargoLock(cargoLock(crate("fork", "1.0.0", git) + crate("adler2", "2.0.1")));
    const { fake } = sources({}, {}, false);
    expect((await audit([{ file: "bun.lock", lock: undefined }, { file: "apps/desktop/Cargo.lock", lock: cargo }], fake)).failures).toEqual([
      "bun.lock is missing.",
      "apps/desktop/Cargo.lock places fork@1.0.0 from git+https://github.com/unknown/fork#deadbeef, which this review cannot read.",
      "OSV gave no result for crates.io:adler2@2.0.1.",
    ]);
  });
});
