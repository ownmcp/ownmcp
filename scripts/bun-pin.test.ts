import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pin, signedText } from "./bun-pin.ts";
import { field, isObject } from "./github.ts";

const jobs = field(Bun.YAML.parse(await Bun.file(path.join(import.meta.dir, "..", ".github", "workflows", "release.yml")).text()), "jobs");
const fixture = (name: string) => path.join(import.meta.dir, "fixtures", "bun", name);
const signed = await Bun.file(fixture("SHASUMS256.txt.asc")).text();
const linux = "94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb";

describe("the signed checksums of a Bun release", () => {
  test("are read when the release key signed them", async () => {
    expect(await signedText(signed)).toContain(`${linux}  bun-linux-x64.zip`);
  });

  test("hold nothing from outside the signed part", async () => {
    expect(await signedText(`${"0".repeat(64)}  bun-linux-x64.zip\n${signed}`)).not.toContain("0".repeat(64));
  });

  test.each([
    ["a changed digest", signed.replace(linux, "0".repeat(64)), undefined],
    ["no signature", `${linux}  bun-linux-x64.zip\n`, undefined],
    ["a signature of another key", signed, "0".repeat(40)],
  ])("are refused with %s", async (_, text, signer) => {
    await expect(signedText(text, signer)).rejects.toThrow("no valid signature");
  });

  test("are refused with a signature of a revoked key", async () => {
    const text = await Bun.file(fixture("revoked-key-checksums.txt.asc")).text();
    await expect(signedText(text, "D264B0189746BB5DD828F25D6A352671E5A860AD", fixture("revoked-key.asc"))).rejects.toThrow("REVKEYSIG");
  });
});

describe("a pin of another Bun version", () => {
  const workflow = `env:\n  BUN_PIN: 1.4.4\njobs:\n  linux:\n    env:\n      BUN_ZIP: bun-linux-x64\n      BUN_SHA256: ${"a".repeat(64)}\n  windows:\n    env:\n      BUN_ZIP: bun-windows-x64\n      BUN_SHA256: ${"b".repeat(64)}\n`;
  const checksums = `${"1".repeat(64)}  bun-linux-x64-baseline.zip\n${"2".repeat(64)}  bun-linux-x64.zip\n${"3".repeat(64)}  bun-windows-x64.zip\n`;

  test.each(["\n", "\r\n"])("moves the version and the digest of each zip in a file with the line ending %j", (ending) => {
    const pinned = workflow.replace("1.4.4", "1.4.5").replace("a".repeat(64), "2".repeat(64)).replace("b".repeat(64), "3".repeat(64));
    expect(pin(workflow.replaceAll("\n", ending), "1.4.5", checksums)).toBe(pinned.replaceAll("\n", ending));
  });

  test("is refused when the release has no checksum for a zip", () => {
    expect(() => pin(workflow, "1.4.5", checksums.replace("bun-windows-x64.zip", "bun-windows-x64-baseline.zip"))).toThrow("hold no bun-windows-x64.zip");
  });
});

describe("a release job that uploads a package", () => {
  const uploads = Object.entries(isObject(jobs) ? jobs : {}).flatMap(([name, job]) => {
    const steps = field(job, "steps");
    return Array.isArray(steps) && steps.some((step) => String(field(step, "uses")).startsWith("actions/upload-artifact@")) ? [{ name, env: field(job, "env"), steps }] : [];
  });
  const script = ({ steps }: { readonly steps: readonly unknown[] }) => steps.map((step) => String(field(step, "run") ?? "")).find((run) => run.includes("$BUN_SHA256")) ?? "";
  const zip = Buffer.from("UEsDBAoAAAAAAMdDl10Y5fr5BAAAAAQAAAAMAAAAYnVuLXRlc3QvYnVuYnVuClBLAQIeAwoAAAAAAMdDl10Y5fr5BAAAAAQAAAAMAAAAAAAAAAEAAACkgQAAAABidW4tdGVzdC9idW5QSwUGAAAAAAEAAQA6AAAALgAAAAAA", "base64");
  const digest = new Bun.CryptoHasher("sha256").update(zip).digest("hex");
  let work = "";

  beforeAll(async () => {
    work = await mkdtemp(path.join(tmpdir(), "bun-download-"));
    await Bun.write(path.join(work, "served.zip"), zip);
    await Bun.write(path.join(work, "bin", "curl"), '#!/bin/bash\nwhile [ "$1" != -o ]; do shift; done\ncat served.zip > "$2"\n');
    await chmod(path.join(work, "bin", "curl"), 0o755);
  });

  afterAll(() => rm(work, { recursive: true, force: true }));

  const download = async (run: string, expected: string) => {
    const temp = await mkdtemp(path.join(work, "temp-"));
    const env = { ...process.env, BUN_PIN: "1.4.5", BUN_ZIP: "bun-test", BUN_SHA256: expected, RUNNER_TEMP: path.basename(temp), GITHUB_PATH: "added" };
    await Bun.write(path.join(work, "added"), "");
    const child = Bun.spawn(["bash", "-eo", "pipefail", "-c", `PATH="$PWD/bin:$PATH"\n${run}`], { cwd: work, env, stdout: "pipe", stderr: "pipe" });
    const [output, code] = await Promise.all([child.stdout.text(), child.exited]);
    return { code, output, files: (await readdir(temp)).sort(), added: await Bun.file(path.join(work, "added")).text(), temp: path.basename(temp) };
  };

  test("exists for three systems", () => {
    expect(uploads.map(({ name }) => name).sort()).toEqual(["package_linux", "package_macos", "package_windows"]);
  });

  test.each(uploads)("$name names the zip and the SHA-256 of its Bun", ({ env }) => {
    expect(String(field(env, "BUN_ZIP"))).toMatch(/^bun-(?:linux-x64|darwin-aarch64|windows-x64)$/u);
    expect(String(field(env, "BUN_SHA256"))).toMatch(/^[0-9a-f]{64}$/u);
  });

  test.each(uploads)("$name starts no Bun before the check", ({ steps }) => {
    const checked = steps.findIndex((step) => String(field(step, "run")).includes("$BUN_SHA256"));
    const started = steps.findIndex((step) => String(field(step, "uses")).startsWith("oven-sh/setup-bun@") || /(?:^|[\s"'(])bunx? /mu.test(String(field(step, "run") ?? "")));
    expect(checked).toBeGreaterThan(-1);
    expect(started).toBeGreaterThan(checked);
  });

  test.each(uploads)("$name adds a Bun with the pinned SHA-256 to the path", async (job) => {
    const { code, files, added, temp } = await download(script(job), digest);
    expect({ code, files, added }).toEqual({ code: 0, files: ["bun-test", "bun-test.zip"], added: `${temp}/bun-test\n` });
  });

  test.each(uploads)("$name unpacks nothing from a zip with another SHA-256", async (job) => {
    const { code, output, files, added } = await download(script(job), "0".repeat(64));
    expect({ code, files, added }).toEqual({ code: 1, files: ["bun-test.zip"], added: "" });
    expect(output).toContain(`has SHA-256 ${digest}`);
  });
});
