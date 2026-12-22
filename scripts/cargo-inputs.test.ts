import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { compiledKey, type Reading } from "./cargo-inputs.ts";

const root = await mkdtemp(path.join(tmpdir(), "cargo-inputs-"));
const workspace = path.join(root, "apps", "desktop");
const cargoHome = path.join(root, "cargo-home");

afterAll(() => rm(root, { recursive: true, force: true }));

const checkout: Readonly<Record<string, string>> = {
  "apps/desktop/Cargo.toml": '[workspace]\nmembers = ["src-tauri", "crates/control"]\n',
  "apps/desktop/Cargo.lock": 'version = 4\n\n[[package]]\nname = "itoa"\nversion = "1.0.17"\n',
  "apps/desktop/rust-toolchain.toml": '[toolchain]\nchannel = "1.100.1"\n',
  "apps/desktop/src-tauri/Cargo.toml": '[package]\nname = "ownmcp"\n',
  "apps/desktop/src-tauri/src/main.rs": "fn main() {}\n",
  "apps/desktop/crates/control/Cargo.toml": '[package]\nname = "ownmcp-control"\n',
};

const reading: Reading = {
  workspace,
  cargoHome,
  env: { ImageOS: "ubuntu26", ImageVersion: "20261214.36.1", CARGO_INCREMENTAL: "0", CARGO_TERM_COLOR: "never", GITHUB_RUN_ID: "51068210189" },
  compiler: "rustc 1.100.1 (20ddd0171 2026-11-25)\nbinary: rustc\nhost: x86_64-unknown-linux-gnu\nrelease: 1.100.1\nLLVM version: 23.1.5\n",
  manifests: ["src-tauri", "crates/control"].map((member) => path.join(workspace, member, "Cargo.toml")),
  libraries: "libwebkit2gtk-4.1-dev:amd64\t2.52.6-0ubuntu0.26.04.2\n",
};

const keyOf = async (files: Readonly<Record<string, string>> = {}, changed: Partial<Reading> = {}): Promise<string> => {
  await rm(root, { recursive: true, force: true });
  await mkdir(root);
  for (const [name, text] of Object.entries({ ...checkout, ...files })) await Bun.write(path.join(root, name), text);
  return compiledKey({ ...reading, ...changed });
};

describe("the key of the compiled debug dependencies", () => {
  test("has one length, so no key is the start of another", async () => {
    expect(await keyOf()).toMatch(/^compiled-debug-[0-9a-f]{64}$/u);
  });

  test.each<[string, Readonly<Record<string, string>>, Partial<Reading>]>([
    ["a second checkout", {}, {}],
    ["another order of the variables and the members", {}, { env: Object.fromEntries(Object.entries(reading.env).toReversed()), manifests: reading.manifests.toReversed() }],
    ["another run", {}, { env: { ...reading.env, GITHUB_RUN_ID: "51068210190" } }],
    ["a change in the source of a workspace crate", { "apps/desktop/src-tauri/src/main.rs": "fn main() { }\n" }, {}],
  ])("stays the same for %s", async (_, files, changed) => {
    expect(await keyOf(files, changed)).toBe(await keyOf());
  });

  test.each<[string, Readonly<Record<string, string>>, Partial<Reading>]>([
    ["another version of the runner image", {}, { env: { ...reading.env, ImageVersion: "20261221.40.1" } }],
    ["another version of a system library", {}, { libraries: "libwebkit2gtk-4.1-dev:amd64\t2.54.0-0ubuntu0.26.04.1\n" }],
    ["another compiler", {}, { compiler: reading.compiler.replace("20ddd0171", "3acc79c0c") }],
    ["other compiler flags", {}, { env: { ...reading.env, RUSTFLAGS: "-C debuginfo=0" } }],
    ["another lock", { "apps/desktop/Cargo.lock": 'version = 4\n\n[[package]]\nname = "itoa"\nversion = "1.0.18"\n' }, {}],
    ["another toolchain file", { "apps/desktop/rust-toolchain.toml": '[toolchain]\nchannel = "1.100.2"\n' }, {}],
    ["another profile of the workspace", { "apps/desktop/Cargo.toml": `${checkout["apps/desktop/Cargo.toml"]}\n[profile.dev]\nopt-level = 1\n` }, {}],
    ["other features in the manifest of a member", { "apps/desktop/crates/control/Cargo.toml": '[package]\nname = "ownmcp-control"\n\n[features]\ndefault = ["std"]\n' }, {}],
    ["a Cargo configuration in the workspace", { "apps/desktop/.cargo/config.toml": "[build]\n" }, {}],
    ["a Cargo configuration at the root of the repository", { ".cargo/config": "[build]\n" }, {}],
    ["a Cargo configuration of the user", { "cargo-home/config.toml": "[build]\n" }, {}],
  ])("changes with %s", async (_, files, changed) => {
    expect(await keyOf(files, changed)).not.toBe(await keyOf());
  });
});
