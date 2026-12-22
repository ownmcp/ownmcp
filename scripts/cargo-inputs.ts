import { appendFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { $ } from "bun";

type Environment = Readonly<Record<string, string | undefined>>;

export interface Reading {
  readonly workspace: string;
  readonly cargoHome: string;
  readonly env: Environment;
  readonly compiler: string;
  readonly manifests: readonly string[];
  readonly libraries: string | null;
}

const compilerVariables = /^(?:CARGO_|RUST|CC|CXX|CFLAGS|LDFLAGS|PKG_CONFIG|MACOSX_DEPLOYMENT_TARGET)/u;
const imageVariables = ["ImageOS", "ImageVersion"];

const upwards = (folder: string): readonly string[] => (folder === path.dirname(folder) ? [folder] : [folder, ...upwards(path.dirname(folder))]);

const configurations = ({ workspace, cargoHome }: Reading): readonly string[] =>
  [...upwards(workspace).map((folder) => path.join(folder, ".cargo")), cargoHome].flatMap((folder) => ["config", "config.toml"].map((name) => path.join(folder, name)));

export const compiledKey = async (reading: Reading): Promise<string> => {
  const files = [...["Cargo.toml", "Cargo.lock", "rust-toolchain.toml"].map((name) => path.join(reading.workspace, name)), ...reading.manifests.toSorted(), ...configurations(reading)];
  const inputs = {
    compiler: reading.compiler,
    libraries: reading.libraries,
    variables: Object.entries(reading.env)
      .filter(([name]) => compilerVariables.test(name) || imageVariables.includes(name))
      .toSorted(([a], [b]) => (a < b ? -1 : 1)),
    files: await Promise.all(
      files.map(async (name) => {
        const file = Bun.file(name);
        return [path.relative(reading.workspace, name), (await file.exists()) ? await file.text() : null];
      }),
    ),
  };
  return `compiled-debug-${new Bun.CryptoHasher("sha256").update(JSON.stringify(inputs)).digest("hex")}`;
};

if (import.meta.main) {
  const { env } = process;
  const workspace = path.join(import.meta.dir, "..", "apps", "desktop");
  $.cwd(workspace);
  const metadata: { readonly packages: readonly { readonly name: string; readonly manifest_path: string }[] } = await $`cargo metadata --locked --no-deps --format-version 1`.quiet().json();
  const key = await compiledKey({
    workspace,
    cargoHome: env.CARGO_HOME ?? path.join(homedir(), ".cargo"),
    env,
    compiler: await $`rustc -vV`.quiet().text(),
    manifests: metadata.packages.map(({ manifest_path }) => manifest_path),
    libraries: process.platform === "linux" ? await $`dpkg-query -W ${"*-dev"}`.quiet().text() : null,
  });
  const lines = `key=${key}\npackages=${metadata.packages.map(({ name }) => `-p ${name}`).join(" ")}\n`;
  console.log(lines);
  if (env.GITHUB_OUTPUT !== undefined) await appendFile(env.GITHUB_OUTPUT, lines);
}
