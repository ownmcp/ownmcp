import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import { bridge, fetched, optionsOf, packagesOf, registryOf, type Release, releaseOf, statesOf, used, withoutLibrary } from "../../test/bridge/library.ts";
import { scratch } from "../../test/harness.ts";

const child = path.join(import.meta.dir, "..", "..", "test", "bridge", "intake-child.ts");
const [old, next, foreign] = [releaseOf(packagesOf("1.0.0")), releaseOf(packagesOf("2.0.0", 43)), releaseOf(packagesOf("2.0.0", 43, "6.6.6"))];
const first = "/app/-/app-2.0.0.tgz";

const half = (bytes: Uint8Array) => bytes.slice(0, bytes.length / 2);
const bytesOf = ({ archives }: Release, pathname: string) => archives.get(pathname) ?? new Uint8Array();

describe("the fetch of a bridge library", () => {
  test("puts every package on the disk and runs no install script", async () => {
    const installation = scratch("bridge");
    const marker = path.join(installation, "ran");
    const [app, ...parts] = packagesOf("1.0.0");
    const release = releaseOf([{ ...app, manifest: { scripts: { postinstall: `echo ran > "${marker}"` } } }, ...parts]);
    expect(await used(optionsOf(installation, release))).toBe("not fetched");
    expect(await fetched(installation, release)).toBe("fetched");
    expect(await used(optionsOf(installation, release))).toEqual({ version: "1.0.0", answer: 42 });
    expect({ states: await statesOf(installation), ran: existsSync(marker) }).toEqual({ states: ["selected"], ran: false });
  }, 60_000);

  const endless = () => new Response(new ReadableStream({ pull: (controller) => controller.enqueue(new Uint8Array(65_536)) }));
  for (const [what, answer, reason] of [
    ["a redirect to the right archive", (pathname: string) => (pathname === first ? Response.redirect("/moved", 302) : pathname === "/moved" ? new Response(bytesOf(next, first)) : undefined), "registry"],
    ["an archive that ends early", (pathname: string) => (pathname === first ? new Response(half(bytesOf(next, first))) : undefined), "archive"],
    ["bytes without an end", (pathname: string) => (pathname === first ? endless() : undefined), "registry"],
    ["another archive of the same length", (pathname: string) => (pathname === first ? new Response(bytesOf(foreign, first)) : undefined), "archive"],
    ["an error", (pathname: string) => (pathname === first ? new Response(bytesOf(next, first), { status: 503 }) : undefined), "registry"],
  ] as const) {
    test(`keeps the selected tree when the registry answers with ${what}`, async () => {
      const installation = scratch("bridge");
      await fetched(installation, old);
      expect(await fetched(installation, next, { answer })).toBe(reason);
      expect({ states: await statesOf(installation), used: await used(optionsOf(installation, old)) }).toEqual({ states: ["selected"], used: { version: "1.0.0", answer: 42 } });
    }, 60_000);
  }

  test("never overwrites a file where the file system reads two names as one", async () => {
    const installation = scratch("bridge");
    const names = ["s.js", "\u017f.js"] as const;
    const probe = scratch("names");
    for (const name of names) writeFileSync(path.join(probe, name), name);
    const isDistinct = (await Bun.file(path.join(probe, names[0])).text()) === names[0];
    const [app, ...parts] = packagesOf("1.0.0");
    const release = releaseOf([{ ...app, files: { ...app.files, [names[0]]: "one", [names[1]]: "two" } }, ...parts]);
    expect(await fetched(installation, release)).toBe(isDistinct ? "fetched" : "disk");
    expect({ states: await statesOf(installation), used: await used(optionsOf(installation, release)) }).toEqual(isDistinct ? { states: ["selected"], used: { version: "1.0.0", answer: 42 } } : { states: [], used: "not fetched" });
  }, 60_000);

  test("never overwrites a file that stands in the staging, and clears it away", async () => {
    const installation = scratch("bridge");
    await fetched(installation, old);
    const folder = path.join(installation, "bridges", bridge);
    const at = () =>
      Effect.sync(() => {
        const [staging = ""] = readdirSync(folder).filter((name) => name.endsWith(".partial"));
        const file = path.join(folder, staging, "node_modules", "part", "index.js");
        if (staging !== "" && !existsSync(file)) writeFileSync(file, "export default 2;");
      });
    expect(await fetched(installation, next, { at })).toBe("disk");
    expect({ states: await statesOf(installation), used: await used(optionsOf(installation, old)) }).toEqual({ states: ["selected"], used: { version: "1.0.0", answer: 42 } });
  }, 60_000);

  test("selects no tree whose files changed while it was staged", async () => {
    const installation = scratch("bridge");
    await fetched(installation, old);
    const folder = path.join(installation, "bridges", bridge);
    const at = () =>
      Effect.sync(() => {
        const [staging = ""] = readdirSync(folder).filter((name) => name.endsWith(".partial"));
        const file = path.join(folder, staging, "node_modules", "app", "index.js");
        if (existsSync(file)) writeFileSync(file, "");
      });
    expect(await fetched(installation, next, { at })).toBe("disk");
    expect({ states: await statesOf(installation), used: await used(optionsOf(installation, old)) }).toEqual({ states: ["selected"], used: { version: "1.0.0", answer: 42 } });
  }, 60_000);

  test("selects nothing where the folder of the bridges is a link, because no use would accept it", async () => {
    const installation = scratch("bridge");
    symlinkSync(scratch("elsewhere"), path.join(installation, "bridges"), "junction");
    expect({ fetched: await fetched(installation, old), states: await statesOf(installation), used: await used(optionsOf(installation, old)) }).toEqual({ fetched: "disk", states: [], used: "not fetched" });
  }, 60_000);

  for (const [halt, states, newLibrary] of [
    ["writing", ["incomplete", "selected"], "missing file"],
    ["renamed", ["selected", "unselected"], "missing file"],
    ["selected", ["previous", "selected"], { version: "2.0.0", answer: 43 }],
  ] as const) {
    test(`a process killed at the step "${halt}" leaves one usable selection`, async () => {
      const installation = scratch("bridge");
      await fetched(installation, old);
      const lockFile = path.join(installation, "next.lock.json");
      writeFileSync(lockFile, JSON.stringify(next.lock));
      const { registry, stop } = registryOf(next.archives);
      const killed = Bun.spawn([process.execPath, child, installation, registry, lockFile, halt], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [stderr, code] = await Promise.all([killed.stderr.text(), killed.exited]);
      await stop();
      expect({ stderr, isKilled: code !== 0 || killed.signalCode === "SIGKILL" }).toEqual({ stderr: "", isKilled: true });
      expect(await statesOf(installation)).toEqual([...states]);
      expect(await used(optionsOf(installation, old))).toEqual({ version: "1.0.0", answer: 42 });
      expect(await used(optionsOf(installation, next))).toEqual(newLibrary);
      expect(await fetched(installation, next)).toBe("fetched");
      expect(await used(optionsOf(installation, next))).toEqual({ version: "2.0.0", answer: 43 });
    }, 120_000);
  }

  test("a bridge without a library needs no request, no folder and no tree", async () => {
    const installation = scratch("bridge");
    const requests: string[] = [];
    const answer = (pathname: string) => void requests.push(pathname);
    expect(await fetched(installation, withoutLibrary, { answer })).toBe("fetched");
    expect({ used: await used(optionsOf(installation, withoutLibrary)), requests, exists: existsSync(path.join(installation, "bridges")) }).toEqual({ used: "no library", requests: [], exists: false });
  });

  test("a bridge without placements for this system is refused before any request", async () => {
    const installation = scratch("bridge");
    const requests: string[] = [];
    const answer = (pathname: string) => void requests.push(pathname);
    expect(await fetched(installation, old, { answer, target: "darwin-aarch64" })).toBe("not in the lock");
    expect({ requests, exists: existsSync(path.join(installation, "bridges", bridge)) }).toEqual({ requests: [], exists: false });
  });
});
