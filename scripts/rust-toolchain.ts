import { appendFile } from "node:fs/promises";
import path from "node:path";
import { $ } from "bun";

export interface Reading {
  readonly channel: string;
  readonly active: string;
  readonly rustc: string;
  readonly cargo: string;
}

const field = (output: string, name: string) => output.split("\n").find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2);

const lf = (text: string) => text.replaceAll("\r", "").trim();

export const channelOf = (toml: string) => /^channel = "(.+)"$/mu.exec(lf(toml))?.[1];

export const problems = (reading: Reading): ReadonlyArray<string> => {
  const [active, rustc, cargo] = [lf(reading.active), lf(reading.rustc), lf(reading.cargo)];
  const { channel } = reading;
  const host = field(rustc, "host");
  const pinned = host !== undefined && active.startsWith(`${channel}-${host} (overridden by '`) && active.endsWith(`rust-toolchain.toml')`);
  return [
    ...(pinned ? [] : [`The active toolchain is '${active}', and rust-toolchain.toml pins ${channel}.`]),
    ...[
      ["rustc", rustc],
      ["cargo", cargo],
    ].flatMap(([tool, output]) => {
      const release = field(output ?? "", "release");
      return release === channel ? [] : [`${tool} reports release ${release ?? "none"}, and rust-toolchain.toml pins ${channel}.`];
    }),
  ];
};

if (import.meta.main) {
  const desktop = path.join(import.meta.dir, "..", "apps", "desktop");
  const channel = channelOf(await Bun.file(path.join(desktop, "rust-toolchain.toml")).text());
  if (channel === undefined) throw new Error("apps/desktop/rust-toolchain.toml names no channel.");
  $.cwd(desktop);
  await $`rustup toolchain install --no-self-update`;
  const reading = { channel, active: await $`rustup show active-toolchain`.quiet().text(), rustc: await $`rustc -Vv`.quiet().text(), cargo: await $`cargo -Vv`.quiet().text() };
  const found = problems(reading);
  for (const problem of found) console.log(`::error file=apps/desktop/rust-toolchain.toml::${problem}`);
  const versions = [await $`rustup --version`.quiet().text(), reading.active, reading.rustc, reading.cargo, await $`rustfmt --version`.quiet().text(), await $`cargo clippy --version`.quiet().text()];
  const receipt = ["```", ...versions.map(lf), "```", ""].join("\n");
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary === undefined) console.log(receipt);
  else await appendFile(summary, receipt);
  process.exitCode = found.length === 0 ? 0 : 1;
}
