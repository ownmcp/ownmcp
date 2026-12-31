import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { move, pin, signedText } from "./bun-pin.ts";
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

const wrongVersions = (file: string, text: string, version: string) => {
  const lines = text.split(/\r?\n/u);
  const own = lines.some((line) => /^ +BUN_PIN: /u.test(line));
  return lines.flatMap((line, index) => {
    const place = `${file}:${index + 1}`;
    const named = /\b(?:bun-version|BUN_PIN): *(.*)$/u.exec(line)?.[1]?.replace(/ +#.*$/u, "").replaceAll(/["']/gu, "");
    if (named !== undefined) return named === version || (own && named === "${{ env.BUN_PIN }}") ? [] : [`${place} names Bun ${named}, and package.json pins ${version}.`];
    const column = /^( *(?:- )?)uses: oven-sh\/setup-bun@/u.exec(line)?.[1]?.length;
    if (column === undefined) return [];
    const rest = lines.slice(index + 1);
    const end = rest.findIndex((next) => next.trim() !== "" && next.search(/\S/u) < column);
    return rest.slice(0, end === -1 ? undefined : end).some((next) => /\bbun-version: /u.test(next)) ? [] : [`${place} sets up Bun without a version, and package.json pins ${version}.`];
  });
};

const root = path.join(import.meta.dir, "..");
const folders = [".github/workflows", "release/registry/workflows"];

const wrongVersionsIn = async (tree: string) => {
  const { packageManager } = await Bun.file(path.join(tree, "package.json")).json();
  const files = (await Promise.all(folders.map(async (folder) => (await readdir(path.join(tree, folder))).filter((name) => /\.ya?ml$/u.test(name)).map((name) => `${folder}/${name}`)))).flat();
  expect(files).toContain(".github/workflows/ci.yml");
  expect(files).toContain("release/registry/workflows/publish.yml");
  return (await Promise.all(files.map(async (file) => wrongVersions(file, await Bun.file(path.join(tree, file)).text(), String(packageManager).replace(/^bun@/u, ""))))).flat();
};

describe("the Bun version of each workflow", () => {
  test("is the one that package.json pins", async () => {
    expect(await wrongVersionsIn(root)).toEqual([]);
  });

  test("is the new one in every workflow and in package.json after a move", async () => {
    const tree = await mkdtemp(path.join(tmpdir(), "bun-move-"));
    try {
      await Promise.all([...folders, "package.json"].map((name) => cp(path.join(root, name), path.join(tree, name), { recursive: true })));
      await move(tree, "99.8.7", ["bun-linux-x64", "bun-darwin-aarch64", "bun-windows-x64"].map((zip) => `${"1".repeat(64)}  ${zip}.zip\n`).join(""));
      expect((await Bun.file(path.join(tree, "package.json")).json()).packageManager).toBe("bun@99.8.7");
      expect(await wrongVersionsIn(tree)).toEqual([]);
    } finally {
      await rm(tree, { recursive: true, force: true });
    }
  });

  const step = (...lines: readonly string[]) => ["    steps:", "      - uses: oven-sh/setup-bun@0c50 # v2.2.0", ...lines, "      - uses: actions/checkout@3d3c", ""].join("\n");

  test.each([
    ["another version", step("        with:", "          bun-version: 1.4.4"), ["w.yml:4 names Bun 1.4.4, and package.json pins 1.4.5."]],
    ["another BUN_PIN", `env:\n  BUN_PIN: 1.4.4\n${step("        with:", "          bun-version: ${{ env.BUN_PIN }}")}`, ["w.yml:2 names Bun 1.4.4, and package.json pins 1.4.5."]],
    ["BUN_PIN without a value in the file", step("        with:", "          bun-version: ${{ env.BUN_PIN }}"), ["w.yml:4 names Bun ${{ env.BUN_PIN }}, and package.json pins 1.4.5."]],
    ["a step without a version", step(), ["w.yml:2 sets up Bun without a version, and package.json pins 1.4.5."]],
    ["a step without a version before one that has it", step() + step("        with:", "          bun-version: 1.4.5"), ["w.yml:2 sets up Bun without a version, and package.json pins 1.4.5."]],
    ["nothing in a step with the pinned version", step("        with:", '          bun-version: "1.4.5" # the pin'), []],
  ])("the check finds %s", (_, text, expected) => {
    expect(wrongVersions("w.yml", text, "1.4.5")).toEqual(expected);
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
