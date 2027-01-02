import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { required } from "./targets.ts";
import { cases, run } from "./fixtures/cases.ts";
import { recordedListing } from "./fixtures/synthetic.ts";
import { appRoot, parseListing } from "./formats.ts";
import { minisignProblem, publicKeyOf } from "./minisign.ts";

const root = await mkdtemp(path.join(tmpdir(), "release-verify-"));
afterAll(() => rm(root, { recursive: true, force: true }));

describe("release:verify", () => {
  cases.forEach((entry, index) => {
    test(entry.name, async () => {
      const { staging, problems } = await run(entry, path.join(root, String(index)));
      const expected = entry.expected(staging);
      if ("contains" in expected) expect(problems).toContain(expected.contains);
      else expect(problems).toEqual(expected.map((wanted) => (typeof wanted === "string" ? wanted : expect.stringMatching(wanted))));
    });
  });
});

describe("Tauri updater signatures", () => {
  test("a signature from tauri signer 2.12.6 verifies its bytes and refuses changed bytes", async () => {
    const fixture = path.join(import.meta.dir, "fixtures", "tauri");
    const payload = new Uint8Array(await Bun.file(path.join(fixture, "payload.txt")).arrayBuffer());
    const signature = await Bun.file(path.join(fixture, "payload.txt.sig")).text();
    const [, line] = Buffer.from(await Bun.file(path.join(fixture, "updater.key.pub")).text(), "base64").toString("utf8").split("\n");
    const key = publicKeyOf(line ?? "");
    if (key === undefined) throw new Error("The fixture holds no minisign public key.");
    expect(key.keyId).toBe("1B025F258FE3D8AA");
    expect(minisignProblem(signature, payload, key)).toBeUndefined();
    expect(minisignProblem(signature, new Uint8Array([...payload, 0x0a]), key)).toBe("does not verify the staged bytes");
  });
});

describe("recorded 7z 23.01 listings of the unsigned packages from main", () => {
  test("the disk image lists the app bundle, its executables and the Applications link", () => {
    const members = parseListing(recordedListing("dmg"));
    const byName = new Map(members.map((member) => [member.name, member]));
    expect(appRoot(members)).toBe("OwnMCP/OwnMCP.app");
    expect(byName.get("OwnMCP/OwnMCP.app/Contents/MacOS/ownmcp-engine")).toEqual({ name: "OwnMCP/OwnMCP.app/Contents/MacOS/ownmcp-engine", type: "file", size: 91158018, mode: 0o755 });
    expect(byName.get("OwnMCP/OwnMCP.app/Contents/Info.plist")).toEqual({ name: "OwnMCP/OwnMCP.app/Contents/Info.plist", type: "file", size: 1243, mode: 0o644 });
    expect(byName.get("OwnMCP/Applications")).toEqual({ name: "OwnMCP/Applications", type: "link", size: 13, mode: 0o755 });
  });

  test("the NSIS setup lists its payload and plugins without modes and without the engine size", () => {
    const members = parseListing(recordedListing("nsis"));
    expect(members.map((member) => member.name)).toEqual([
      "$PLUGINSDIR/System.dll",
      "$PLUGINSDIR/modern-wizard.bmp",
      "$PLUGINSDIR/nsDialogs.dll",
      "$PLUGINSDIR/nsis_tauri_utils.dll",
      "$PLUGINSDIR/StartMenu.dll",
      "$PLUGINSDIR/NSISdl.dll",
      "ownmcp.exe",
      "ownmcp-engine.exe",
    ]);
    expect(members.at(-1)).toEqual({ name: "ownmcp-engine.exe", type: "file", size: undefined, mode: undefined });
  });
});

describe("the Windows setup", () => {
  test("swaps every program and library of the release in both orders", async () => {
    const hooks = await Bun.file(path.join(import.meta.dir, "../apps/desktop/src-tauri/windows/hooks.nsh")).text();
    const macro = (name: string) => new RegExp(`!macro ${name}\\b[^]*?!macroend`, "u").exec(hooks)?.[0] ?? "";
    const swapped = (order: string) => [...macro(`EACH_PROGRAM_FILE_APP_${order}`).matchAll(/"([^"]+)"/gu)].map(([, name]) => name).sort();
    const released = required["windows-x86_64"].map(({ member }) => path.posix.basename(member)).filter((name) => /\.(?:exe|dll|node|dat)$/u.test(name)).sort();
    expect({ last: swapped("LAST"), first: swapped("FIRST") }).toEqual({ last: released, first: released });
  });

  test("ends every program in the folder of the app, also one with two hyphens in its name, and no file of another name", async () => {
    const hooks = await Bun.file(path.join(import.meta.dir, "../apps/desktop/src-tauri/windows/hooks.nsh")).text();
    const names = new RegExp(`^${/\$ours = .*? \+ '(ownmcp.*)\$\$'/u.exec(hooks)?.[1]}$`, "iu");
    const programs = required["windows-x86_64"].map(({ member }) => path.posix.basename(member)).filter((name) => name.endsWith(".exe"));
    const ended = [...programs, "ownmcp-two-words.exe", "ownmcp-engine.exe.2.old"];
    expect({ ended: ended.filter((name) => names.test(name)), left: ["uninstall.exe", "ownmcp_0.1.0_x64-setup.exe", "myownmcp.exe"].filter((name) => names.test(name)) }).toEqual({ ended, left: [] });
  });
});
