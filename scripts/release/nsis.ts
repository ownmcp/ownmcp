import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { download } from "../../packages/icu/download.ts";

export const pinned = {
  url: "https://github.com/tauri-apps/binary-releases/releases/download/nsis-3.13/nsis-3.13.zip",
  archive: "ba63dffc4410ee89193e1cb5a41989991bd77c61068da17e3156d136b7b0b3d8",
  directory: "nsis-3.13",
  version: "v3.13",
  compiler: "4ec390d0f96f9728507fbc2f4e91311dd90bfc6c8ddfe2159357b3651ae151c0",
} as const;

export const fallbackDirectory = "NSIS-3.13";

export type Toolchain = {
  readonly nsisPath: string | undefined;
  readonly compiler: string | undefined;
  readonly version: string | undefined;
  readonly sha256: string | undefined;
  readonly fallback: readonly string[];
};

export const toolchainProblems = (toolchain: Toolchain) => [
  ...(toolchain.nsisPath === undefined ? ["NSIS_PATH is unset, so the bundler takes makensis from PATH"] : []),
  ...(toolchain.nsisPath !== undefined && toolchain.compiler === undefined ? [`${toolchain.nsisPath} holds no makensis.exe`] : []),
  ...(toolchain.compiler !== undefined && toolchain.version !== pinned.version ? [`${toolchain.compiler} reports ${toolchain.version ?? "no version"}, and the release pins NSIS ${pinned.version}`] : []),
  ...(toolchain.compiler !== undefined && toolchain.sha256 !== pinned.compiler ? [`${toolchain.compiler} has SHA-256 ${toolchain.sha256 ?? "none"}, and the release pins ${pinned.compiler}`] : []),
  ...toolchain.fallback.map((directory) => `the bundler downloaded its own NSIS into ${directory}`),
];

const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

const output = (command: readonly string[], env = process.env) => {
  const ran = Bun.spawnSync([...command], { env, stdout: "pipe", stderr: "pipe" });
  return ran.exitCode === 0 ? ran.stdout.toString().trim() : undefined;
};

export const readToolchain = (nsisPath: string | undefined, toolsDirectory: string): Toolchain => {
  const candidate = nsisPath === undefined ? undefined : path.join(nsisPath, "makensis.exe");
  const compiler = candidate !== undefined && existsSync(candidate) ? candidate : undefined;
  return {
    nsisPath,
    compiler,
    version: compiler === undefined ? undefined : output([compiler, "-VERSION"]),
    sha256: compiler === undefined ? undefined : sha256(readFileSync(compiler)),
    fallback: [path.join(toolsDirectory, fallbackDirectory)].filter((directory) => existsSync(directory)),
  };
};

export const install = async (parent: string) => {
  const file = path.join(parent, `${pinned.directory}.zip`);
  await Bun.write(file, await download(pinned.url, pinned.archive));
  const extracted = Bun.spawnSync(["7z", "x", "-y", `-o${parent}`, file], { stdout: "ignore", stderr: "inherit" });
  if (extracted.exitCode !== 0) throw new Error(`7z could not extract ${file}.`);
  return path.join(parent, pinned.directory);
};

export type Refusal = { readonly exitCode: number | null; readonly installed: boolean };

const tooOld = 1150;

export const refusalProblems = ({ exitCode, installed }: Refusal) => [
  ...(exitCode === tooOld ? [] : [`the setup ends with ${exitCode} on Windows 8, and it has to end with ${tooOld}`]),
  ...(installed ? ["the setup installs OwnMCP on Windows 8"] : []),
];

export const refusalOf = (setup: string, programs: string): Refusal => {
  const script = "$env:__COMPAT_LAYER = 'WIN8RTM'; (Start-Process -FilePath $env:OWNMCP_SETUP -ArgumentList '/S' -Wait -PassThru).ExitCode";
  const ended = output(["powershell", "-NoProfile", "-NonInteractive", "-Command", script], { ...process.env, OWNMCP_SETUP: path.resolve(setup) });
  return { exitCode: ended === undefined || ended === "" ? null : Number(ended), installed: existsSync(path.join(programs, "OwnMCP")) };
};

if (import.meta.main) {
  const [command, directory] = process.argv.slice(2);
  if (command === "install" && directory !== undefined) {
    console.log(await install(directory));
  } else if (command === "record" && directory !== undefined) {
    const toolchain = readToolchain(process.env.NSIS_PATH, directory);
    const problems = toolchainProblems(toolchain);
    console.log(JSON.stringify(toolchain, null, 2));
    for (const problem of problems) console.error(`::error::${problem}`);
    process.exitCode = problems.length === 0 ? 0 : 1;
  } else if (command === "refuses" && directory !== undefined) {
    const refusal = refusalOf(directory, process.env["LOCALAPPDATA"] ?? "");
    console.log(JSON.stringify(refusal));
    for (const problem of refusalProblems(refusal)) {
      console.error(`::error::${problem}`);
      process.exitCode = 1;
    }
  } else {
    console.error("Usage: bun scripts/release/nsis.ts install <parent directory> | record <tauri tools directory> | refuses <setup>");
    process.exitCode = 1;
  }
}
