import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { channelOf, problems } from "./rust-toolchain.ts";

const toml = '[toolchain]\nchannel = "1.100.1"\nprofile = "minimal"\ncomponents = ["rustfmt", "clippy"]\n';

const active = "1.100.1-x86_64-unknown-linux-gnu (overridden by '/home/user/o/apps/desktop/rust-toolchain.toml')\n";

const rustc = "rustc 1.100.1 (20ddd0171 2026-11-25)\nbinary: rustc\ncommit-hash: 20ddd01716a87c0fcf06ae4752d85a4abc15bcdf\ncommit-date: 2026-11-25\nhost: x86_64-unknown-linux-gnu\nrelease: 1.100.1\nLLVM version: 23.1.5\n";

const cargo =
  "cargo 1.100.1 (3acc79c0c 2026-11-05)\nrelease: 1.100.1\ncommit-hash: 3acc79c0c841844675bc53a605922dbfc441e750\ncommit-date: 2026-11-05\nhost: x86_64-unknown-linux-gnu\nlibgit2: 1.9.6 (sys:0.21.0 vendored)\nos: Ubuntu 24.4.0 (noble) [64-bit]\n";

const windows = (text: string) => text.replaceAll("x86_64-unknown-linux-gnu", "x86_64-pc-windows-msvc").replaceAll("\n", "\r\n");

const reading = { channel: "1.100.1", active, rustc, cargo };

describe("the pinned Rust toolchain", () => {
  test("reads its channel from rust-toolchain.toml with either line ending", () => {
    expect([channelOf(toml), channelOf(toml.replaceAll("\n", "\r\n")), channelOf("[toolchain]\n")]).toEqual(["1.100.1", "1.100.1", undefined]);
  });

  test("passes when rust-toolchain.toml selects it and rustc and cargo report its release, on Linux and on Windows", () => {
    const onWindows = { ...reading, active: "1.100.1-x86_64-pc-windows-msvc (overridden by 'D:\\a\\ownmcp\\ownmcp\\apps\\desktop\\rust-toolchain.toml')\r\n", rustc: windows(rustc), cargo: windows(cargo) };
    expect({ linux: problems(reading), windows: problems(onWindows) }).toEqual({ linux: [], windows: [] });
  });

  test("fails when a directory override or another channel selects the toolchain, or rustc or cargo reports another release", () => {
    expect({
      override: problems({ ...reading, active: "1.100.1-x86_64-unknown-linux-gnu (directory override for '/home/user/tc')\n" }),
      channel: problems({ ...reading, channel: "1.100.0" }),
      cargo: problems({ ...reading, cargo: cargo.replace("release: 1.100.1", "release: 1.99.0") }),
    }).toEqual({
      override: ["The active toolchain is '1.100.1-x86_64-unknown-linux-gnu (directory override for '/home/user/tc')', and rust-toolchain.toml pins 1.100.1."],
      channel: [
        "The active toolchain is '1.100.1-x86_64-unknown-linux-gnu (overridden by '/home/user/o/apps/desktop/rust-toolchain.toml')', and rust-toolchain.toml pins 1.100.0.",
        "rustc reports release 1.100.1, and rust-toolchain.toml pins 1.100.0.",
        "cargo reports release 1.100.1, and rust-toolchain.toml pins 1.100.0.",
      ],
      cargo: ["cargo reports release 1.99.0, and rust-toolchain.toml pins 1.100.1."],
    });
  });
});

const desktop = path.join(import.meta.dir, "..", "apps", "desktop");
const pin = channelOf(await Bun.file(path.join(desktop, "rust-toolchain.toml")).text()) ?? "";
const pinned = (text: string) => text.replaceAll("1.100.1", pin);
const install = "rustup toolchain install --no-self-update";

const stub = `import { appendFileSync } from "node:fs";
const command = process.argv.slice(2).join(" ");
appendFileSync(process.env.STUB_LOG, process.cwd() + "\\t" + command + "\\n");
const output = JSON.parse(process.env.STUB_OUTPUTS)[command];
if (output === undefined) process.exit(2);
process.stdout.write(output);
`;

const versions = { rustup: "rustup 1.29.3 (2026-11-02)", rustfmt: "rustfmt 1.11.0-stable (20ddd01716 2026-11-25)", clippy: "clippy 0.1.100 (20ddd01716 2026-11-25)" };

const run = async (selected: string) => {
  const directory = await mkdtemp(path.join(tmpdir(), "rust-toolchain-"));
  try {
    const source = path.join(directory, "stub.ts");
    await Bun.write(source, stub);
    for (const tool of ["rustup", "rustc", "cargo", "rustfmt"]) {
      if (process.platform === "win32") await Bun.write(path.join(directory, `${tool}.cmd`), `@"${process.execPath}" "${source}" ${tool} %*\r\n`);
      else {
        await Bun.write(path.join(directory, tool), `#!/bin/sh\nexec "${process.execPath}" "${source}" ${tool} "$@"\n`);
        await chmod(path.join(directory, tool), 0o755);
      }
    }
    const outputs = {
      [install]: "",
      "rustup show active-toolchain": `${selected}\n`,
      "rustup --version": `${versions.rustup}\n`,
      "rustc -Vv": pinned(rustc),
      "cargo -Vv": pinned(cargo),
      "rustfmt --version": `${versions.rustfmt}\n`,
      "cargo clippy --version": `${versions.clippy}\n`,
    };
    const key = Object.keys(process.env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "rust-toolchain.ts")], {
      env: { ...process.env, [key]: `${directory}${path.delimiter}${process.env[key] ?? ""}`, GITHUB_STEP_SUMMARY: path.join(directory, "summary.md"), STUB_LOG: path.join(directory, "calls.log"), STUB_OUTPUTS: JSON.stringify(outputs) },
      stdout: "pipe",
    });
    const [exit, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    const calls = (await Bun.file(path.join(directory, "calls.log")).text()).split("\n");
    return {
      exit,
      errors: stdout.split("\n").filter((line) => line.startsWith("::error")).map((line) => line.trimEnd()),
      installedIn: calls.filter((call) => call.endsWith(`\t${install}`)).map((call) => call.split("\t")[0]),
      receipt: await Bun.file(path.join(directory, "summary.md")).text(),
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const receipt = (selected: string) => ["```", versions.rustup, selected, pinned(rustc).trim(), pinned(cargo).trim(), versions.rustfmt, versions.clippy, "```", ""].join("\n");

describe("the Rust toolchain step", () => {
  test("installs the pin in apps/desktop, writes the receipt and exits 0 when the pin file selects the toolchain", async () => {
    const selected = `${pin}-x86_64-unknown-linux-gnu (overridden by '${path.join(desktop, "rust-toolchain.toml")}')`;
    expect(await run(selected)).toEqual({ exit: 0, errors: [], installedIn: [desktop], receipt: receipt(selected) });
  });

  test("writes the receipt and exits 1 with an annotation when RUSTUP_TOOLCHAIN selects the toolchain", async () => {
    const selected = `${pin}-x86_64-unknown-linux-gnu (overridden by environment variable RUSTUP_TOOLCHAIN)`;
    expect(await run(selected)).toEqual({
      exit: 1,
      errors: [`::error file=apps/desktop/rust-toolchain.toml::The active toolchain is '${selected}', and rust-toolchain.toml pins ${pin}.`],
      installedIn: [desktop],
      receipt: receipt(selected),
    });
  });
});
