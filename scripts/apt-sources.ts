import { readdir } from "node:fs/promises";
import { $ } from "bun";

const sourcesDir = "/etc/apt/sources.list.d";
const ubuntuName = "ubuntu.sources";
const sourcesPath = `${sourcesDir}/${ubuntuName}`;
const disabledDir = "/etc/apt/sources.list.d.disabled";

const entry = (uri: string, suites: string): string =>
  [`Types: deb`, `URIs: ${uri}`, `Suites: ${suites}`, "Components: main universe restricted multiverse", "Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg", ""].join("\n");

export const missingSources = (current: string | undefined, osRelease: string): string | undefined => {
  if (current !== undefined && /^Types:.*\bdeb\b/mu.test(current)) return undefined;
  const codename = /^VERSION_CODENAME=(\S+)$/mu.exec(osRelease)?.[1];
  if (codename === undefined) throw new Error("/etc/os-release names no VERSION_CODENAME.");
  return [entry("http://archive.ubuntu.com/ubuntu/", `${codename} ${codename}-updates ${codename}-backports`), entry("http://security.ubuntu.com/ubuntu/", `${codename}-security`)].join("\n");
};

export const foreignSources = (names: readonly string[]): readonly string[] => names.filter((name) => /\.(?:list|sources)$/u.test(name) && name !== ubuntuName);

if (import.meta.main) {
  const foreign = foreignSources(await readdir(sourcesDir));
  if (foreign.length > 0) {
    await $`sudo mkdir -p ${disabledDir}`.quiet();
    await $`sudo mv ${foreign.map((name) => `${sourcesDir}/${name}`)} ${disabledDir}/`.quiet();
    console.log(`Disabled the apt sources ${foreign.join(", ")}, so apt-get update reads only the Ubuntu archive.`);
  }
  const file = Bun.file(sourcesPath);
  const sources = missingSources((await file.exists()) ? await file.text() : undefined, await Bun.file("/etc/os-release").text());
  if (sources !== undefined) {
    console.log(`::warning::${sourcesPath} holds no Ubuntu source on image ${process.env["ImageVersion"] ?? "unknown"}, so the archive sources are written.`);
    await $`sudo tee ${sourcesPath} < ${new Response(sources)}`.quiet();
  }
}
