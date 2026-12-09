import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { authorized, buildIds, elfMachine, machoCpu, minisignKey, peMachine, type Staging, stage } from "./fixtures/synthetic.ts";
import { buildMarker } from "./manifest.ts";
import { minisignProblem, publicKeyOf, verify } from "./verify.ts";

const root = await mkdtemp(path.join(tmpdir(), "release-verify-"));
afterAll(() => rm(root, { recursive: true, force: true }));

let runs = 0;
const check = async ({ files, manifest, feed }: Staging, manifestText = JSON.stringify(manifest)) => {
  const run = path.join(root, String(runs++));
  const staging = path.join(run, "staging");
  await mkdir(staging, { recursive: true });
  for (const [name, bytes] of files) await Bun.write(path.join(staging, name), bytes);
  if (feed !== undefined) await Bun.write(path.join(staging, "stable.json"), JSON.stringify(feed));
  await Bun.write(path.join(run, "manifest.json"), manifestText);
  return verify(staging, path.join(run, "manifest.json"));
};

const build = (staging: Staging, target: string) => {
  const found = staging.manifest.builds.find((entry) => entry.target === target);
  if (found === undefined) throw new Error(`The staging has no ${target} build.`);
  return found;
};

const artifact = (staging: Staging, kind: string) => {
  const found = staging.manifest.builds.flatMap((entry) => entry.artifacts).find((entry) => entry.kind === kind);
  if (found === undefined) throw new Error(`The staging has no ${kind}.`);
  return found;
};

const app = "OwnMCP.app.tar.gz";
const setup = "OwnMCP_0.1.0_x64-setup.exe";
const deb = "OwnMCP_0.1.0_amd64.deb";

describe("a complete release", () => {
  test("a signed release with its feed verifies", async () => {
    expect(await check(stage())).toEqual([]);
  });

  test("an unsigned candidate without a feed verifies", async () => {
    expect(await check(stage({ signed: false }))).toEqual([]);
  });
});

describe("the manifest", () => {
  test("an unknown property, product or component fails to decode", async () => {
    const staging = stage();
    for (const altered of [{ ...staging.manifest, notes: "extra" }, { ...staging.manifest, component: "cli" }, { ...staging.manifest, product: "ownmcp/other" }]) {
      const [problem, ...rest] = await check(staging, JSON.stringify(altered));
      expect(rest).toEqual([]);
      expect(problem).toContain("manifest.json: ");
    }
  });

  test("a tag that names another version fails", async () => {
    const staging = stage();
    staging.manifest.tag = "v0.1.2";
    expect(await check(staging)).toEqual(["The tag v0.1.2 does not name the version 0.1.0."]);
  });

  test("a staged file the manifest does not name fails", async () => {
    const staging = stage();
    staging.files.set("notes.txt", new Uint8Array([1]));
    expect(await check(staging)).toEqual(["notes.txt: the manifest does not name this staged entry."]);
  });
});

describe("missing assets", () => {
  test("a missing package fails", async () => {
    const staging = stage();
    staging.files.delete(deb);
    expect(await check(staging)).toEqual([`${deb}: the file is missing from the staging directory.`]);
  });

  test("a feed without the entry of a released target fails", async () => {
    const staging = stage();
    delete staging.feed?.platforms["linux-x86_64-deb"];
    expect(await check(staging)).toEqual(["stable.json: the feed lacks the entry linux-x86_64-deb."]);
  });
});

describe("digests and bytes", () => {
  test("swapped container digests fail on both containers", async () => {
    const staging = stage();
    const dmg = artifact(staging, "dmg");
    const archive = artifact(staging, "app");
    [dmg.sha256, archive.sha256] = [archive.sha256, dmg.sha256];
    expect(await check(staging)).toEqual([
      `${dmg.file}: SHA-256 ${archive.sha256}, and the manifest records ${dmg.sha256}.`,
      `${app}: SHA-256 ${dmg.sha256}, and the manifest records ${archive.sha256}.`,
    ]);
  });

  test("a recompressed package fails its digest and its signature", async () => {
    const staging = stage();
    const recompressed = stage({ debGzipLevel: 1 }).files.get(deb) ?? new Uint8Array();
    staging.files.set(deb, recompressed);
    const problems = await check(staging);
    expect(problems).toContain(`${deb}: SHA-256 ${new Bun.CryptoHasher("sha256").update(recompressed).digest("hex")}, and the manifest records ${artifact(staging, "deb").sha256}.`);
    expect(problems).toContain(`${deb}.sig: the signature does not verify the staged bytes.`);
  });

  test("one changed byte fails the length-preserving digest and the signature", async () => {
    const staging = stage();
    const bytes = new Uint8Array(staging.files.get(setup) ?? new Uint8Array());
    const last = bytes.length - 1;
    bytes[last] = (bytes[last] ?? 0) ^ 1;
    staging.files.set(setup, bytes);
    expect(await check(staging)).toEqual([
      `${setup}: SHA-256 ${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}, and the manifest records ${artifact(staging, "nsis").sha256}.`,
      `${setup}.sig: the signature does not verify the staged bytes.`,
    ]);
  });
});

describe("build identity", () => {
  test("a build ID reused by another target fails", async () => {
    const staging = stage();
    build(staging, "linux-x86_64").buildId = buildIds["windows-x86_64"];
    expect(await check(staging)).toEqual([
      `The build ID ${buildIds["windows-x86_64"]} names more than one build.`,
      `${deb}: usr/bin/ownmcp-engine embeds ${buildMarker("linux-x86_64", buildIds["linux-x86_64"])}, and the manifest requires ${buildMarker("linux-x86_64", buildIds["windows-x86_64"])}.`,
    ]);
  });

  test("a payload that embeds the identity of another build fails", async () => {
    const foreign = buildMarker("darwin-aarch64", buildIds["darwin-aarch64"]);
    expect(await check(stage({ markers: { "linux-x86_64": foreign } }))).toEqual([
      `${deb}: usr/bin/ownmcp-engine embeds ${foreign}, and the manifest requires ${buildMarker("linux-x86_64", buildIds["linux-x86_64"])}.`,
    ]);
  });

  test("an engine without a build identity fails", async () => {
    expect(await check(stage({ markers: { "darwin-aarch64": "no identity" } }))).toEqual([`${app}: Contents/MacOS/ownmcp-engine embeds no build identity.`]);
  });
});

describe("component binding", () => {
  test("a packaged lock that differs from the binding fails in each bound payload", async () => {
    const lock = new Uint8Array(Buffer.from('{"format":"fixture","packages":["recompressed"]}\n'));
    const digest = new Bun.CryptoHasher("sha256").update(lock).digest("hex");
    const recorded = build(stage(), "linux-x86_64").binding;
    if (recorded._tag !== "Bound") throw new Error("The linux build has no binding.");
    expect(await check(stage({ lock }))).toEqual([
      `${app}: Contents/Resources/bridge.lock.json has SHA-256 ${digest}, and the binding records ${recorded.lock.sha256}.`,
      `${deb}: usr/lib/OwnMCP/bridge.lock.json has SHA-256 ${digest}, and the binding records ${recorded.lock.sha256}.`,
    ]);
  });

  test("a binding that names a mapping the payload lacks fails", async () => {
    const staging = stage();
    const binding = build(staging, "linux-x86_64").binding;
    if (binding._tag !== "Bound") throw new Error("The linux build has no binding.");
    binding.mappings[0].member = "usr/lib/OwnMCP/mappings/telegram.mjs";
    expect(await check(staging)).toEqual([`${deb}: usr/lib/OwnMCP/mappings/telegram.mjs is missing from the payload.`]);
  });
});

describe("signatures and keys", () => {
  test("a missing detached signature fails", async () => {
    const staging = stage();
    staging.files.delete(`${setup}.sig`);
    expect(await check(staging)).toEqual([`${setup}.sig: the file is missing from the staging directory.`]);
  });

  test("a feed artifact recorded without a detached signature fails", async () => {
    const staging = stage();
    artifact(staging, "deb").signatures.detached = { _tag: "Absent", reason: "Unsigned." };
    expect(await check(staging)).toEqual([`${deb}: the feed delivers it without a detached signature.`, `${deb}.sig: the manifest does not name this staged entry.`]);
  });

  test("a feed entry whose signature differs from the staged one fails", async () => {
    const staging = stage();
    const entry = staging.feed?.platforms["windows-x86_64-nsis"];
    if (entry === undefined) throw new Error("The feed has no NSIS entry.");
    entry.signature = "";
    expect(await check(staging)).toEqual([`stable.json: windows-x86_64-nsis carries another signature than ${setup}.`]);
  });

  test("signatures by another key fail", async () => {
    const other = minisignKey();
    expect(await check(stage({ signer: other }))).toEqual(
      [app, setup, deb].map((file) => `${file}.sig: the signature names the key ${other.keyId}, and the authorized key is ${authorized.keyId}.`),
    );
  });

  test("signatures by another key under the authorized key ID fail", async () => {
    const impostor = minisignKey(Buffer.from(authorized.keyId, "hex").reverse());
    expect(await check(stage({ signer: impostor }))).toEqual([app, setup, deb].map((file) => `${file}.sig: the signature does not verify the staged bytes.`));
  });

  test("an authorized key ID that does not match its public key fails", async () => {
    const staging = stage();
    if (staging.manifest.updaterKey._tag !== "Minisign") throw new Error("The staging has no updater key.");
    staging.manifest.updaterKey.publicKey = minisignKey().publicKey;
    const problems = await check(staging);
    expect(problems[0]).toBe(`The authorized key ID ${authorized.keyId} does not match its public key.`);
  });

  test("a binary signed by another team fails", async () => {
    expect(await check(stage({ signingTeam: "ZZZZZ99999" }))).toEqual(
      ["Contents/MacOS/ownmcp", "Contents/MacOS/ownmcp-engine"].map((member) => `${app}: ${member} is signed by the team ZZZZZ99999, and the manifest records ABCDE12345.`),
    );
  });

  test("an ad hoc signed app recorded with a Developer ID fails", async () => {
    const staging = stage({ signed: false });
    const archive = artifact(staging, "app");
    archive.signatures.native = { _tag: "DeveloperId", teamId: "ABCDE12345" };
    expect(await check(staging)).toEqual(["Contents/MacOS/ownmcp", "Contents/MacOS/ownmcp-engine"].map((member) => `${app}: ${member} carries no Developer ID signature.`));
  });
});

describe("archive members", () => {
  test("a link that shadows a checked DEB member fails", async () => {
    expect(await check(stage({ debLink: "./usr/bin/ownmcp-engine" }))).toEqual([`${deb}: the deb cannot be read: the archive holds usr/bin/ownmcp-engine twice.`]);
  });

  test("a DEB with a member dpkg does not expect fails", async () => {
    expect(await check(stage({ debExtraMember: true }))).toEqual([
      `${deb}: the deb cannot be read: the package members are debian-binary, control.tar.gz, data.tar.gz, _gpgbuilder, and a DEB holds debian-binary, control.tar.gz, data.tar.gz in this order.`,
    ]);
  });
});

describe("versions", () => {
  test("an absent CFBundleShortVersionString fails", async () => {
    expect(await check(stage({ payloadVersion: { app: null } }))).toEqual([`${app}: CFBundleShortVersionString is absent.`]);
  });

  test("an absent NSIS ProductVersion fails", async () => {
    expect(await check(stage({ payloadVersion: { nsis: null } }))).toEqual([`${setup}: ProductVersion is absent.`]);
  });

  test("a 0.1.1 label around a 0.1.0 DEB fails", async () => {
    expect(await check(stage({ version: "0.1.1", payloadVersion: { deb: "0.1.0" } }))).toEqual(["OwnMCP_0.1.1_amd64.deb: Version is 0.1.0, and the manifest requires 0.1.1."]);
  });

  test("a stale NSIS ProductVersion fails", async () => {
    expect(await check(stage({ version: "0.1.1", payloadVersion: { nsis: "0.1.0" } }))).toEqual([
      "OwnMCP_0.1.1_x64-setup.exe: ProductVersion is 0.1.0, and the manifest requires 0.1.1.",
    ]);
  });

  test("a feed that announces a stale version fails", async () => {
    const staging = stage();
    if (staging.feed !== undefined) staging.feed.version = "0.0.9";
    expect(await check(staging)).toEqual(["stable.json: the feed announces 0.0.9, and the manifest releases 0.1.0."]);
  });
});

describe("targets and machine types", () => {
  test("a DEB for another architecture fails", async () => {
    expect(await check(stage({ debArchitecture: "arm64" }))).toEqual([`${deb}: Architecture is arm64, and the manifest requires amd64.`]);
  });

  test("a feed entry that points to another target's artifact fails", async () => {
    const staging = stage();
    const [windows, linux] = [staging.feed?.platforms["windows-x86_64-nsis"], staging.feed?.platforms["linux-x86_64-deb"]];
    if (windows === undefined || linux === undefined) throw new Error("The feed lacks an entry.");
    [windows.url, linux.url] = [linux.url, windows.url];
    expect(await check(staging)).toEqual([
      `stable.json: windows-x86_64-nsis points to ${windows.url}, and the manifest records ${linux.url}.`,
      `stable.json: linux-x86_64-deb points to ${linux.url}, and the manifest records ${windows.url}.`,
    ]);
  });

  test("a feed entry for a target the release lacks fails", async () => {
    const staging = stage();
    if (staging.feed !== undefined) staging.feed.platforms["linux-aarch64-deb"] = { signature: "", url: "https://ownmcp.dev/releases/0.1.0/x.deb" };
    expect(await check(staging)).toEqual(["stable.json: the entry linux-aarch64-deb delivers no artifact of this release."]);
  });

  test("an artifact kind under another target fails", async () => {
    const staging = stage();
    artifact(staging, "deb").kind = "nsis";
    expect(await check(staging)).toContain(`${deb}: the kind nsis does not belong to the target linux-x86_64.`);
  });

  test("an AMD64 setup fails", async () => {
    expect(await check(stage({ setupMachine: peMachine.x86_64 }))).toEqual([`${setup}: the setup is pe/x86_64, and the NSIS setup must be pe/x86.`]);
  });

  test("an arm64 engine in the amd64 DEB fails", async () => {
    expect(await check(stage({ debEngineMachine: elfMachine.arm64 }))).toEqual([
      `${deb}: usr/bin/ownmcp-engine is elf/arm64, and the target linux-x86_64 requires elf/x86_64.`,
    ]);
  });

  test("an x86_64 app for the arm64 target fails", async () => {
    expect(await check(stage({ appCpu: machoCpu.x86_64 }))).toEqual(
      ["Contents/MacOS/ownmcp", "Contents/MacOS/ownmcp-engine"].map((member) => `${app}: ${member} is macho/x86_64, and the target darwin-aarch64 requires macho/arm64.`),
    );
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
