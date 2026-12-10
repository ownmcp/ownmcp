import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Effect, Result } from "effect";
import { type Candidate, type Found, locateAmong, newestVersion, printedVersion, select, versionLine } from "./locator.ts";

const outcome = (found: ReadonlyArray<Found>) =>
  Result.match(select(found), { onSuccess: (installation) => ({ uses: installation.executable }), onFailure: (refused) => ({ refused: refused.reason, found: refused.found }) });

describe("ChromeLocator", () => {
  test("uses the newest Stable build from M158 on and refuses an older Stable or another channel by name", () => {
    expect([
      outcome([{ executable: "/a", channel: "stable", version: "158.0.8127.89" }, { executable: "/b", channel: "stable", version: "158.0.8127.107" }]),
      outcome([{ executable: "/old", channel: "stable", version: "157.0.7000.1" }, { executable: "/beta", channel: "beta", version: "159.0.1.2" }]),
      outcome([{ executable: "/beta", channel: "beta", version: "159.0.1.2" }]),
      outcome([]),
    ]).toEqual([
      { uses: "/b" },
      { refused: "version", found: "Google Chrome 157.0.7000.1 at /old" },
      { refused: "channel", found: "Google Chrome beta at /beta" },
      { refused: "absent", found: "no Google Chrome" },
    ]);
  });

  test("reads the version line of each channel and the newest version directory beside chrome.exe", () => {
    expect([versionLine("Google Chrome 158.0.8127.89 \n"), versionLine("Google Chrome 159.0.1.2 beta"), versionLine("Google Chrome 160.0.1.2 unstable"), versionLine("Chromium 158.0.8127.89")]).toEqual([
      { version: "158.0.8127.89", channel: "stable" },
      { version: "159.0.1.2", channel: "beta" },
      { version: "160.0.1.2", channel: "dev" },
      undefined,
    ]);
    expect(newestVersion(["158.0.8127.9", "158.0.8127.107", "SetupMetrics", "Dictionaries"])).toBe("158.0.8127.107");
  });

  test.skipIf(process.platform === "win32")("runs each installed candidate for its version and refuses a Stable build that prints an old version", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ownmcp-locator-"));
    try {
      const executable = (name: string, line: string) => {
        const file = path.join(root, name, "chrome");
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, `#!/bin/sh\necho "${line}"\n`);
        chmodSync(file, 0o755);
        return file;
      };
      const run = (candidates: ReadonlyArray<Candidate>) => Effect.runPromise(Effect.match(locateAmong(candidates), { onSuccess: (found) => found.version, onFailure: (refused) => refused.reason }));
      const stable = executable("chrome", "Google Chrome 158.0.8127.89");
      const old = executable("old", "Google Chrome 157.0.7000.1");
      expect(await Promise.all([run([{ executable: stable, channel: "stable", version: printedVersion(stable, "stable") }]), run([{ executable: old, channel: "stable", version: printedVersion(old, "stable") }]), run([{ executable: path.join(root, "missing"), channel: "stable", version: () => "158.0.0.0" }])])).toEqual(["158.0.8127.89", "version", "absent"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
