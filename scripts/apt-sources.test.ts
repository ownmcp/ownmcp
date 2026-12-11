import { describe, expect, test } from "bun:test";
import { foreignSources, missingSources } from "./apt-sources.ts";

const osRelease = 'PRETTY_NAME="Ubuntu 26.04.1 LTS"\nVERSION_ID="26.04"\nVERSION_CODENAME=resolute\nID=ubuntu\n';

const imageSources = `## Note, this file is written by cloud-init on first boot of an instance
Types: deb
URIs: mirror+file:/etc/apt/apt-mirrors.txt
Suites: resolute resolute-updates resolute-backports
Components: main universe restricted multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg

Types: deb
URIs: mirror+file:/etc/apt/apt-mirrors.txt
Suites: resolute-security
Components: main universe restricted multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
`;

describe("the Ubuntu sources", () => {
  test("stay as the image wrote them", () => {
    expect(missingSources(imageSources, osRelease)).toBeUndefined();
  });

  test.each([
    ["absent", undefined],
    ["empty", ""],
    ["only comments", "## Note, this file is written by cloud-init on first boot of an instance\n"],
  ])("get the archive and security suites of the codename when the file is %s", (_, current) => {
    const sources = missingSources(current, osRelease);
    expect(sources).toContain("URIs: http://archive.ubuntu.com/ubuntu/\nSuites: resolute resolute-updates resolute-backports\n");
    expect(sources).toContain("URIs: http://security.ubuntu.com/ubuntu/\nSuites: resolute-security\n");
  });

  test("need a codename", () => {
    expect(() => missingSources(undefined, "ID=ubuntu\n")).toThrow("/etc/os-release names no VERSION_CODENAME.");
  });
});

describe("the foreign sources", () => {
  test("are every source list beside the Ubuntu sources", () => {
    expect(foreignSources(["microsoft-prod.list", "ubuntu.sources", "git-core-ppa.sources", "README", "old.list.save"])).toEqual(["microsoft-prod.list", "git-core-ppa.sources"]);
  });
});
