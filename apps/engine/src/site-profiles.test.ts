import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { accountLayout } from "@ownmcp.dev/browser/profile";
import { processTable } from "@ownmcp.dev/browser/processes";
import { Duration, Effect } from "effect";
import { TestClock } from "effect/testing";
import { siteFolder, siteProfiles } from "./site-profiles.ts";

const roots: Array<string> = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const setUp = () => {
  const data = mkdtempSync(path.join(tmpdir(), "ownmcp-site-profiles-"));
  roots.push(data);
  const profileOf = (folder: string) => {
    const { root } = accountLayout(data, folder);
    mkdirSync(path.join(root, "profile"), { recursive: true });
    writeFileSync(path.join(root, "profile", "Cookies"), "signed in");
    return folder;
  };
  return { profileOf, stands: (folder: string) => existsSync(path.join(accountLayout(data, folder).root, "profile", "Cookies")), profiles: siteProfiles(data, processTable()) };
};

const played = <A, E>(work: Effect.Effect<A, E>) => Effect.runPromise(work.pipe(Effect.provide(TestClock.layer())));

test("a profile with a sign-in stays for 14 days after its last use, one without goes at once, and the profile of an account stays", async () => {
  const { profileOf, stands, profiles } = setUp();
  const [kept, left, running, account] = [siteFolder({ scope: "claude", origin: "https://a.example" }), siteFolder({ scope: "claude", origin: "https://b.example" }), siteFolder({ scope: "claude", origin: "https://c.example" }), "0a1b2c"].map(profileOf);
  if (kept === undefined || left === undefined || running === undefined || account === undefined) throw new Error("No profile was made.");
  const sweep = Effect.as(profiles.swept((folder) => folder === running), undefined);
  const standing = Effect.sync(() => [kept, left, running, account].map(stands));
  const seen = await played(
    Effect.gen(function* () {
      yield* profiles.stays(kept, "https://a.example");
      yield* sweep;
      const first = yield* standing;
      yield* TestClock.adjust(Duration.days(13));
      yield* profiles.stays(kept, "https://a.example");
      yield* TestClock.adjust(Duration.days(14));
      yield* sweep;
      const onLastDay = yield* standing;
      yield* TestClock.adjust(Duration.hours(1));
      yield* sweep;
      return [first, onLastDay, yield* standing];
    }),
  );
  expect(seen).toEqual([
    [true, false, true, true],
    [true, false, true, true],
    [false, false, true, true],
  ]);
});

test("two assistants and two websites have four profiles", () => {
  const folders = ["claude", "codex"].flatMap((scope) => ["https://a.example", "https://b.example"].map((origin) => siteFolder({ scope, origin })));
  expect(new Set(folders).size).toBe(4);
});
