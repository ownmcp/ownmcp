import { describe, expect, test } from "bun:test";
import { minimumOf, type Seal, sealProblems } from "./seal.ts";

const app = "/Volumes/OwnMCP/OwnMCP.app";

const bundle = (seal: string, flags: string) => `Executable=${app}/Contents/MacOS/ownmcp-desktop
Identifier=dev.ownmcp.desktop
Format=app bundle with Mach-O thin (arm64)
CodeDirectory v=20400 size=31819 flags=${flags} hashes=988+3 location=embedded
Signature=adhoc
Info.plist entries=15
TeamIdentifier=not set
${seal}
Internal requirements count=0 size=12`;

const member = (flags: string) => `CodeDirectory v=20400 size=12007 flags=${flags} hashes=372+0 location=embedded
Signature=adhoc
TeamIdentifier=not set`;

const sealed: Seal = {
  app,
  verify: { exitCode: 0, text: "" },
  details: bundle("Sealed Resources version=2 rules=13 files=8", "0x2(adhoc)"),
  minimum: "15.2",
  members: [
    { path: "Contents/Frameworks/ownmcp-sqlcipher.node", details: member("0x20002(adhoc,linker-signed)"), minimum: "15.2" },
    { path: "Contents/MacOS/ownmcp-desktop", details: member("0x2(adhoc)"), minimum: "11.0" },
  ],
};

describe("the macOS signature check", () => {
  test("accepts an ad hoc sealed bundle whose addon keeps its linker signature", () => {
    expect(sealProblems(sealed)).toEqual([]);
  });

  test("names a bundle that the linker signed without a resource seal", () => {
    expect(
      sealProblems({
        ...sealed,
        verify: { exitCode: 1, text: `${app}: code has no resources but signature indicates they must be present` },
        details: bundle("Sealed Resources=none", "0x20002(adhoc,linker-signed)"),
      }),
    ).toEqual([
      `codesign --verify --strict --deep refuses ${app}: ${app}: code has no resources but signature indicates they must be present`,
      `${app} has no version 2 resource seal`,
    ]);
  });

  test("names the hardened runtime, a Team ID and a missing signature", () => {
    expect(
      sealProblems({
        ...sealed,
        members: [
          { path: "Contents/MacOS/ownmcp-engine", details: member("0x10002(adhoc,runtime)"), minimum: "13.0" },
          { path: "Contents/MacOS/ownmcp", details: "CodeDirectory v=20400 flags=0x0(none)\nSignature size=9000\nTeamIdentifier=ABCDE12345", minimum: "11.0" },
          { path: "Contents/MacOS/ownmcp-stdio", details: "code object is not signed at all", minimum: "11.0" },
        ],
      }),
    ).toEqual([
      "Contents/MacOS/ownmcp-engine enables the hardened runtime",
      "Contents/MacOS/ownmcp has no ad hoc signature",
      "Contents/MacOS/ownmcp names a Team ID",
      "Contents/MacOS/ownmcp-stdio has no ad hoc signature",
      "Contents/MacOS/ownmcp-stdio names a Team ID",
    ]);
  });

  test("names a file that needs a newer macOS than the app asks for", () => {
    const members = sealed.members.map((held) => (held.path.endsWith(".node") ? { ...held, minimum: "26.0" } : held));
    expect(sealProblems({ ...sealed, members })).toEqual([`Contents/Frameworks/ownmcp-sqlcipher.node needs macOS 26.0, and ${app} opens from macOS 15.2 on`]);
  });

  test.each([
    ["a file of today", "Load command 9\n      cmd LC_BUILD_VERSION\n  cmdsize 32\n platform MACOS\n    minos 13.0\n      sdk 26.5\n   ntools 1\n     tool LD\n  version 1267.0", "13.0"],
    ["a file of an old linker", "Load command 8\n      cmd LC_VERSION_MIN_MACOSX\n  cmdsize 16\n  version 10.13\n      sdk 10.15", "10.13"],
  ])("reads the lowest macOS of %s", (_, build, expected) => {
    expect(minimumOf(build)).toBe(expected);
  });
});
