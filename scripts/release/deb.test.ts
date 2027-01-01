import { describe, expect, test } from "bun:test";
import linux from "../../apps/desktop/src-tauri/tauri.linux.conf.json";
import release from "../../apps/desktop/src-tauri/tauri.release.json";
import { required } from "../../release/targets.ts";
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

describe("the DEB inventory", () => {
  test("accepts the package the release lays out", () => {
    expect(inventoryProblems(sound)).toEqual([]);
  });

  test("has the desktop file under the product name, which a notification names", () => {
    expect(expectedFiles.filter((file) => file.endsWith(".desktop")).map(String)).toEqual([`usr/share/applications/${linux.productName}.desktop`]);
  });

  test("has each icon the app is built with, 48 px for a notification on Xfce among them", () => {
    const sizes: Readonly<Record<string, string>> = { "32x32": "32x32", "48x48": "48x48", "128x128": "128x128", "128x128@2x": "256x256@2" };
    const built = release.bundle.icon.filter((icon) => icon.endsWith(".png")).map((icon) => `usr/share/icons/hicolor/${sizes[icon.slice("icons/".length, -".png".length)]}/apps/ownmcp-desktop.png`);
    const isIcon = (file: string) => file.startsWith("usr/share/icons/");
    expect(built).toContain("usr/share/icons/hicolor/48x48/apps/ownmcp-desktop.png");
    expect(expectedFiles.map(String).filter(isIcon)).toEqual(built);
    expect(required["linux-x86_64"].map(({ member }) => member).filter(isIcon)).toEqual(built);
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

  test("names a package that installs on a system below the glibc floor", () => {
    const depends = expectedDepends.map((entry) => (entry.startsWith("libc6") ? "libc6 (>= 2.36)" : entry));
    expect(inventoryProblems({ ...sound, control: new Map([...sound.control, ["Depends", depends.join(", ")]]) })).toEqual([`Depends lists ${JSON.stringify(depends)}, expected ${JSON.stringify(expectedDepends)}`]);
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
