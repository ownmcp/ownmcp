import { describe, expect, test } from "bun:test";
import { expectedControl, expectedDepends, expectedFiles, floor, gstPlugin, highestGlibc, imageProblems, type Inventory, inventoryProblems, parseOsRelease } from "./deb.ts";

const versionReferences = `
Version References:
  required from libgcc_s.so.1:
    0x0b792650 0x00 10 GCC_3.0
  required from libc.so.6:
    0x09691a75 0x00 09 GLIBC_2.2.5
    0x069691b4 0x00 08 GLIBC_2.34
    0x0d696914 0x00 07 GLIBC_2.4
`;

const desktopEntry = "[Desktop Entry]\nCategories=Utility;\nExec=ownmcp-desktop %U\nName=OwnMCP\nMimeType=x-scheme-handler/ownmcp\n";

const sound: Inventory = {
  control: new Map<string, string>([...Object.entries(expectedControl), ["Depends", expectedDepends.join(", ")]]),
  files: new Map(expectedFiles.map((file) => [file, file === gstPlugin.file ? gstPlugin.sha256 : "0".repeat(64)] as const)),
  desktopEntry,
  glibc: new Map([["usr/bin/ownmcp", "2.34"]]),
};

const built = new Map([
  ["usr/bin/ownmcp-desktop", "286cfdab94be344d8ab970ee68ac87b84d5ee0731512d09a668b6f1b98bdaae6"],
  ["usr/bin/ownmcp-stdio", "6f5e60dcdbb74966303dd93bf2f66b2a3d7d6f27a9fa25a9153da6dc0e60b82d"],
  ["usr/bin/ownmcp", "b966e3e4c4a03333aa992efbb04ce9178044f1b6a23f97a646c1dd09a9aa017b"],
  ["usr/bin/ownmcp-engine", "484e3da367d2ce6eba42e36ffb95654ef9d06a3a6d9de8a60386a130974c6dd3"],
  ["usr/share/applications/ownmcp.desktop", "c743d422d282be7890ce714b5a48306abc49da1b94d6f0b986cd9756e717e8c6"],
  ["usr/share/icons/hicolor/256x256@2/apps/ownmcp-desktop.png", "4732cea6c47fbbd14a46f345790c61f512aaa9390a1c86f3218fa2944b209226"],
  ["usr/share/icons/hicolor/128x128/apps/ownmcp-desktop.png", "1b2d4e8e6211439cbe69b0348faa8789889a74f07a715ecd4d60b68409b79058"],
  ["usr/share/icons/hicolor/32x32/apps/ownmcp-desktop.png", "900a31ed604d9feadf727cbaa438eaf5f7fd0e5ab80af0a30c9de9d8fd66298d"],
  ["usr/lib/ownmcp/libownmcp-icu.so", "b6163b188bc1edef1c63bbb455d48690e97934f9c45e1fcce808b4aa30ace3a8"],
  ["usr/lib/ownmcp/icudt79l.dat", "208a8392975e81a351fd9e3759f7a2c7a5659c97ef258c7a7435e2d9c31a61ce"],
  ["usr/lib/ownmcp/ownmcp-sqlcipher.node", "636cd2b50b2ff5cea472c46550211120c5ae54f466b021c71eb9ad6c6cfcc2e5"],
  ["usr/lib/ownmcp/repair.txt", "cdc993bd0df33de022ddeef6a612f3e1f02e4506d0ea2cf7eef63e93888e8fd8"],
  ["usr/lib/ownmcp/guides/local.txt", "502904c57605e65f642fd8dd5b86dc76b4d10b2fd90459b9113d8163be6f4235"],
  ["usr/lib/ownmcp/guides/leave-client.txt", "674e4a4594a7197da636b63779cdf1d8b07681515e84c1ff3fc99298688e31c7"],
  ["usr/lib/ownmcp/guides/start-fresh.txt", "4f2ac582d7b9486ea8ab64b48e43c2750fb85529a315292884240ca9e92cec25"],
  ["usr/lib/ownmcp/gstreamer-1.0/libgsttauriasset.so", "7e94585bd146e20022df4fee574f10967840bae9ded3b5099a13b182cdb0d2f8"],
]);

describe("the DEB inventory", () => {
  test("accepts the package the release lays out", () => {
    expect(inventoryProblems(sound)).toEqual([]);
  });

  test("accepts the files of a DEB the release workflow built", () => {
    expect(inventoryProblems({ ...sound, files: built })).toEqual([]);
  });

  test("names a missing repair.txt, a plugin with other bytes, an extra dependency and a binary above the glibc floor", () => {
    const files = new Map(sound.files);
    files.delete("usr/lib/ownmcp/repair.txt");
    files.set(gstPlugin.file, "f".repeat(64));
    const problems = inventoryProblems({
      ...sound,
      control: new Map([...sound.control, ["Depends", `${expectedDepends.join(", ")}, libfoo1`]]),
      files,
      glibc: new Map([["usr/bin/ownmcp-engine", "2.42"]]),
    });
    expect(problems).toEqual([
      `Depends lists ${JSON.stringify([...expectedDepends, "libfoo1"])}, expected ${JSON.stringify(expectedDepends)}`,
      "usr/lib/ownmcp/repair.txt is missing",
      `${gstPlugin.file} has SHA-256 ${"f".repeat(64)}, and the bundler pins ${gstPlugin.sha256}`,
      `usr/bin/ownmcp-engine needs GLIBC_2.42, above the floor ${floor.glibc}`,
    ]);
  });

  test("names a desktop entry that starts the command line instead of the desktop app", () => {
    expect(inventoryProblems({ ...sound, desktopEntry: "[Desktop Entry]\nCategories=Utility;\nExec=ownmcp %U\nName=OwnMCP\nMimeType=x-scheme-handler/ownmcp\n" })).toEqual(["the desktop entry starts no ownmcp-desktop with %U"]);
  });

  test("names a package that hides under another name, without a description and outside its menu", () => {
    expect(inventoryProblems({ ...sound, control: new Map([...sound.control, ["Package", "own-mcp"], ["Description", "(none)"]]), desktopEntry: "[Desktop Entry]\nCategories=\nExec=ownmcp-desktop %U\nName=ownmcp\nMimeType=x-scheme-handler/ownmcp\n" })).toEqual([
      'control Package is "own-mcp", expected "ownmcp"',
      `control Description is "(none)", expected ${JSON.stringify(expectedControl.Description)}`,
      "the desktop entry is not named OwnMCP",
      "the desktop entry is outside the category Utility",
    ]);
  });

  test("names a package that leaves out the tray library", () => {
    expect(inventoryProblems({ ...sound, control: new Map([...sound.control, ["Depends", "libwebkit2gtk-4.1-0, libgtk-3-0"]]) })).toEqual([
      `Depends lists ["libwebkit2gtk-4.1-0","libgtk-3-0"], expected ${JSON.stringify(expectedDepends)}`,
    ]);
  });

  test("reads the highest GLIBC version a binary references", () => {
    expect(highestGlibc(versionReferences)).toBe("2.34");
  });
});

describe("the build image", () => {
  test("passes Debian 13 with glibc 2.41 and names an Ubuntu runner", () => {
    const debian = parseOsRelease('PRETTY_NAME="Debian GNU/Linux 13 (trixie)"\nVERSION_ID="13"\nID=debian\n');
    const ubuntu = parseOsRelease('PRETTY_NAME="Ubuntu 24.04.3 LTS"\nVERSION_ID="24.04"\nID=ubuntu\n');
    expect([
      imageProblems({ system: debian.get("ID") ?? "", release: debian.get("VERSION_ID") ?? "", glibc: "2.41" }),
      imageProblems({ system: ubuntu.get("ID") ?? "", release: ubuntu.get("VERSION_ID") ?? "", glibc: "2.39" }),
    ]).toEqual([[], ["the build image is ubuntu 24.04, and the DEB builds on debian 13", "the build image has glibc 2.39, and the floor is glibc 2.41"]]);
  });
});
