import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

export const fingerprint = "F3DCC08A8572C0749B3E18888EAB4D40A7B22B59";

const key = path.join(import.meta.dir, "bun-release-key.asc");

export const signedText = async (signed: string, signer = fingerprint, keyFile = key): Promise<string> => {
  const gpg = Bun.which("gpg");
  if (gpg === null) throw new Error("gpg is missing, and the checksums of Bun need a signature check.");
  const home = await mkdtemp(path.join(tmpdir(), "bun-pin-"));
  try {
    const run = (args: readonly string[], stdin: string) => Bun.spawnSync([gpg, "--homedir", path.basename(home), "--batch", "--no-autostart", ...args], { cwd: path.dirname(home), stdin: Buffer.from(stdin), stdout: "pipe", stderr: "pipe" });
    const imported = run(["--import"], await Bun.file(keyFile).text());
    if (imported.exitCode !== 0) throw new Error(`gpg could not import ${keyFile}.\n${imported.stderr}`);
    const checked = run(["--status-fd", "2", "--decrypt"], signed);
    const status = checked.stderr.toString().split(/\r?\n/u);
    const valid = status.some((line) => line.startsWith("[GNUPG:] GOODSIG ")) && status.some((line) => line.startsWith("[GNUPG:] VALIDSIG ") && line.endsWith(` ${signer}`));
    if (checked.exitCode !== 0 || !valid) throw new Error(`The checksums of Bun have no valid signature of ${signer}.\n${checked.stderr}`);
    return checked.stdout.toString();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
};

export const pin = (workflow: string, version: string, checksums: string): string => {
  const digests = new Map(checksums.split(/\r?\n/u).flatMap((line) => {
    const [, digest, zip] = /^([0-9a-f]{64}) [ *](\S+)\.zip$/u.exec(line) ?? [];
    return digest === undefined || zip === undefined ? [] : [[zip, digest] as const];
  }));
  return workflow
    .replace(/^( +BUN_PIN: ).+$/mu, `$1${version}`)
    .replaceAll(/^( +BUN_ZIP: (\S+)\r?\n +BUN_SHA256: ).+$/gmu, (_, before: string, zip: string) => {
      const digest = digests.get(zip);
      if (digest === undefined) throw new Error(`The checksums of Bun ${version} hold no ${zip}.zip.`);
      return `${before}${digest}`;
    });
};

if (import.meta.main) {
  const version = Bun.argv[2] ?? "";
  if (!/^\d+\.\d+\.\d+$/u.test(version)) throw new Error("Usage: bun scripts/bun-pin.ts <version>");
  const url = `https://github.com/oven-sh/bun/releases/download/bun-v${version}/SHASUMS256.txt.asc`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}.`);
  const checksums = await signedText(await response.text());
  for (const name of ["ci.yml", "release.yml"]) {
    const file = path.join(import.meta.dir, "..", ".github", "workflows", name);
    await Bun.write(file, pin(await Bun.file(file).text(), version, checksums));
  }
}
