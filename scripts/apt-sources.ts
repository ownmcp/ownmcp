import { $ } from "bun";

export const sourcesPath = "/etc/apt/sources.list.d/ubuntu.sources";

const entry = (uri: string, suites: string): string =>
  [`Types: deb`, `URIs: ${uri}`, `Suites: ${suites}`, "Components: main universe restricted multiverse", "Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg", ""].join("\n");

export const missingSources = (current: string | undefined, osRelease: string): string | undefined => {
  if (current !== undefined && /^Types:.*\bdeb\b/mu.test(current)) return undefined;
  const codename = /^VERSION_CODENAME=(\S+)$/mu.exec(osRelease)?.[1];
  if (codename === undefined) throw new Error("/etc/os-release names no VERSION_CODENAME.");
  return [entry("http://archive.ubuntu.com/ubuntu/", `${codename} ${codename}-updates ${codename}-backports`), entry("http://security.ubuntu.com/ubuntu/", `${codename}-security`)].join("\n");
};

if (import.meta.main) {
  const file = Bun.file(sourcesPath);
  const sources = missingSources((await file.exists()) ? await file.text() : undefined, await Bun.file("/etc/os-release").text());
  if (sources !== undefined) {
    console.log(`::warning::${sourcesPath} holds no Ubuntu source on image ${process.env["ImageVersion"] ?? "unknown"}, so the archive sources are written.`);
    await $`sudo tee ${sourcesPath} < ${new Response(sources)}`.quiet();
  }
}
