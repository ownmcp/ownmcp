import { describe, expect, test } from "bun:test";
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
