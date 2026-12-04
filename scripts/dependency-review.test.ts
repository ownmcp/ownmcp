import { describe, expect, test } from "bun:test";
import { type Advisory, audit, changedPlacements, type Package, packageId, readBunLock, readCargoLock, releaseAgeMs, review, type Sources } from "./dependency-review.ts";

const bunLock = (packages: Record<string, readonly unknown[]>) =>
  `{\n  "lockfileVersion": 2,\n  "configVersion": 1,\n  "workspaces": {},\n  "packages": ${JSON.stringify(packages, null, 2).replace(/\n}$/, ",\n}")},\n}\n`;

const eslint = ["eslint@10.16.0", "", { dependencies: { "cross-spawn": "^7.0.6" } }, "sha512-Xu3P"];
const spawn = (version: string) => [`cross-spawn@${version}`, "", { dependencies: { "path-key": "^3.1.0" } }, "sha512-Q1"];

const cargoLock = (packages: string) => `version = 4\n\n${packages}`;
const crate = (name: string, version: string, source = 'source = "registry+https://github.com/rust-lang/crates.io-index"') => `[[package]]\nname = "${name}"\nversion = "${version}"\n${source}\n\n`;

const decidedAt = new Date("2026-12-04T12:00:00.000Z");
const cutoff = new Date(decidedAt.getTime() - releaseAgeMs);

const sources = (published: Readonly<Record<string, Date | undefined>>, advisories: Readonly<Record<string, readonly Advisory[]>> = {}) => {
  const lookups: string[] = [];
  const fake: Sources = {
    publishedAt: async (pkg) => {
      lookups.push(packageId(pkg));
      return published[packageId(pkg)];
    },
    advisories: async (packages: readonly Package[]) => new Map(packages.flatMap((pkg) => (packageId(pkg) in advisories || !("missing" in advisories) ? [[packageId(pkg), advisories[packageId(pkg)] ?? []] as const] : []))),
  };
  return { fake, lookups };
};

const introduced = (base: Record<string, readonly unknown[]>, head: Record<string, readonly unknown[]>) => changedPlacements("bun.lock", readBunLock(bunLock(base)), readBunLock(bunLock(head))).introduced;

describe("reading the locks", () => {
  test("tells external, workspace and unread placements of bun.lock apart", () => {
    const lock = readBunLock(
      bunLock({
        eslint,
        "@ownmcp/actions": ["@ownmcp/actions@workspace:packages/actions"],
        fork: ["fork@github:someone/fork#0a1b2c3", {}, "someone-fork-0a1b2c3"],
        mirrored: ["mirrored@1.0.0", "https://npm.example.com/", {}, "sha512-AA"],
      }),
    );
    expect(Object.fromEntries(lock)).toEqual({
      eslint: { kind: "external", package: { ecosystem: "npm", name: "eslint", version: "10.16.0" } },
      "@ownmcp/actions": { kind: "workspace" },
      fork: { kind: "unread", source: "fork@github:someone/fork#0a1b2c3" },
      mirrored: { kind: "unread", source: "mirrored@1.0.0" },
    });
  });

  test("tells registry, workspace and git crates of Cargo.lock apart", () => {
    const lock = readCargoLock(cargoLock(crate("adler2", "2.0.1") + crate("ownmcp", "0.1.0", "") + crate("forked", "0.3.0", 'source = "git+https://github.com/someone/forked?rev=0a1b#0a1b2c3d"')));
    expect(Object.fromEntries(lock)).toEqual({
      "adler2@2.0.1": { kind: "external", package: { ecosystem: "crates.io", name: "adler2", version: "2.0.1" } },
      "ownmcp@0.1.0": { kind: "workspace" },
      "forked@0.3.0": { kind: "unread", source: "git+https://github.com/someone/forked?rev=0a1b#0a1b2c3d" },
    });
  });

  test("refuses a lock format it does not know", () => {
    expect(() => readCargoLock("version = 3\n")).toThrow("apps/desktop/Cargo.lock has a format this review cannot read.");
    expect(() => readBunLock('{ "lockfileVersion": 1, "packages": {} }')).toThrow("bun.lock has a format this review cannot read.");
  });
});

describe("the review of changed placements", () => {
  test("lists a moved version as introduced and its old version as replaced, and leaves unchanged entries out", () => {
    const changes = changedPlacements("bun.lock", readBunLock(bunLock({ eslint, "cross-spawn": spawn("7.0.6") })), readBunLock(bunLock({ eslint, "cross-spawn": spawn("7.1.2") })));
    expect(changes.introduced.map(({ key, resolution }) => [key, resolution.kind === "external" ? resolution.package.version : resolution.kind])).toEqual([["cross-spawn", "7.1.2"]]);
    expect(changes.replaced.map(({ key }) => key)).toEqual(["cross-spawn"]);
  });

  test("passes a version published at the cutoff and fails one published a millisecond later", async () => {
    const placements = introduced({ eslint }, { eslint, "cross-spawn": spawn("7.1.2"), "eslint/cross-spawn": spawn("7.1.1") });
    const { fake } = sources({ "npm:cross-spawn@7.1.2": cutoff, "npm:cross-spawn@7.1.1": new Date(cutoff.getTime() + 1) });
    expect((await review(placements, decidedAt, fake)).failures).toEqual([`npm:cross-spawn@7.1.1 was published at ${new Date(cutoff.getTime() + 1).toISOString()}, after the cutoff ${cutoff.toISOString()}.`]);
  });

  test("looks up one version once for two placements", async () => {
    const placements = introduced({}, { "cross-spawn": spawn("7.1.2"), "eslint/cross-spawn": spawn("7.1.2") });
    const { fake, lookups } = sources({ "npm:cross-spawn@7.1.2": cutoff });
    expect({ verdict: (await review(placements, decidedAt, fake)).failures, lookups }).toEqual({ verdict: [], lookups: ["npm:cross-spawn@7.1.2"] });
  });

  test("fails a version without a publication time, an unread source and a missing OSV result", async () => {
    const placements = introduced({}, { "cross-spawn": spawn("7.1.2"), fork: ["fork@github:someone/fork#0a1b2c3", {}, "x"] });
    const { fake } = sources({}, { missing: [] });
    expect((await review(placements, decidedAt, fake)).failures).toEqual([
      "bun.lock places fork from fork@github:someone/fork#0a1b2c3, which this review cannot read.",
      "npm:cross-spawn@7.1.2 has no valid publication time in the registry.",
      "OSV gave no result for npm:cross-spawn@7.1.2.",
    ]);
  });

  test("fails a high or unrated advisory and records an informational one", async () => {
    const placements = introduced({}, { "cross-spawn": spawn("7.0.6"), eslint });
    const { fake } = sources(
      { "npm:cross-spawn@7.0.6": cutoff, "npm:eslint@10.16.0": cutoff },
      {
        "npm:cross-spawn@7.0.6": [{ id: "GHSA-ghv9-86vm-4v8m", severity: "CRITICAL", informational: undefined }, { id: "GHSA-low", severity: "LOW", informational: undefined }],
        "npm:eslint@10.16.0": [{ id: "RUSTSEC-unrated", severity: undefined, informational: undefined }, { id: "RUSTSEC-old", severity: undefined, informational: "unmaintained" }],
      },
    );
    const verdict = await review(placements, decidedAt, fake);
    expect(verdict.failures).toEqual(["npm:cross-spawn@7.0.6 has the advisory GHSA-ghv9-86vm-4v8m (CRITICAL).", "npm:eslint@10.16.0 has the advisory RUSTSEC-unrated (no severity)."]);
    expect(verdict.records).toContain("npm:eslint@10.16.0 has the notice RUSTSEC-old (unmaintained).");
  });
});

describe("the audit of the whole lock", () => {
  test("finds a new advisory on an unchanged version", async () => {
    const lock = readBunLock(bunLock({ eslint, "cross-spawn": spawn("7.0.6") }));
    const { fake } = sources({}, { "npm:cross-spawn@7.0.6": [{ id: "GHSA-ghv9-86vm-4v8m", severity: "CRITICAL", informational: undefined }] });
    expect((await audit([lock], fake)).failures).toEqual(["npm:cross-spawn@7.0.6 has the advisory GHSA-ghv9-86vm-4v8m (CRITICAL)."]);
  });
});
