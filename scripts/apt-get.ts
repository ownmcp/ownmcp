import { readdir } from "node:fs/promises";
import path from "node:path";
import { $ } from "bun";

const mirrorsPath = "/etc/apt/apt-mirrors.txt";
const sourcesDir = "/etc/apt/sources.list.d";
const listsDir = "/var/lib/apt/lists";
const attempts = 3;
const updateSeconds = 60;
const downloadSeconds = 120;
const secondsToStop = 10;

export const mirrorsOf = (list: string): readonly string[] =>
  list
    .split("\n")
    .flatMap((line) => {
      const [url] = line.trim().split(/\s+/u);
      if (url === undefined || url === "" || url.startsWith("#")) return [];
      return [{ url, priority: Number(/\spriority:(\d+)/u.exec(line)?.[1] ?? Number.MAX_SAFE_INTEGER) }];
    })
    .sort((left, right) => left.priority - right.priority)
    .map(({ url }) => url);

export const firstMirrorLast = (list: string): string => {
  const [first, ...others] = mirrorsOf(list);
  return [...others, ...(first === undefined ? [] : [first])].map((url, index) => `${url}\tpriority:${index + 1}\n`).join("");
};

export const stoppedByTimeout = (status: number): boolean => status === 124 || status === 137;

export const archivesOf = (args: readonly string[]): string => args.flatMap((arg) => /^Dir::Cache::Archives=(.+)$/u.exec(arg)?.[1] ?? [])[0] ?? "/var/cache/apt/archives";

const mirrorList = async (): Promise<string | undefined> => {
  const file = Bun.file(mirrorsPath);
  if (!(await file.exists())) return undefined;
  const sources = await Promise.all((await readdir(sourcesDir)).map((name) => Bun.file(path.join(sourcesDir, name)).text()));
  return sources.some((source) => source.includes(`mirror+file:${mirrorsPath}`)) ? await file.text() : undefined;
};

const bytesIn = async (directories: readonly string[]): Promise<number> => Number((await $`sudo du -scb ${directories}`.quiet().nothrow().text()).trim().split("\n").at(-1)?.split("\t")[0] ?? 0);

const fetchPackages = async (seconds: number, args: readonly string[]): Promise<number> => {
  const directories = [listsDir, archivesOf(args)];
  const start = performance.now();
  const tried: string[] = [];
  let bytes = 0;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const list = await mirrorList();
    if (list === undefined) console.log(`The apt sources do not use ${mirrorsPath}, so every attempt has the same source.`);
    const first = list === undefined ? undefined : mirrorsOf(list)[0];
    tried.push(first ?? "the apt sources");
    const before = await bytesIn(directories);
    const status = await Bun.spawn(["sudo", "timeout", `--kill-after=${secondsToStop}`, String(seconds), "apt-get", ...args], { stdio: ["ignore", "inherit", "inherit"] }).exited;
    if (!stoppedByTimeout(status)) return status;
    bytes += Math.max(0, (await bytesIn(directories)) - before);
    if (attempt < attempts) {
      console.log(`::warning::apt-get ${args[0]} was not done after ${seconds} s with ${first === undefined ? "the apt sources" : `${first} as the first mirror`}, attempt ${attempt} of ${attempts}.`);
      if (list !== undefined) {
        const next = firstMirrorLast(list);
        await $`sudo tee ${mirrorsPath} < ${new Response(next)}`.quiet();
        console.log(`${mirrorsPath} was:\n${list.trimEnd()}\nand is now:\n${next.trimEnd()}`);
      }
    }
  }
  const total = Math.round((performance.now() - start) / 1000);
  console.log(`::error::apt-get ${args[0]} was not done after ${attempts} attempts of ${seconds} s: ${(bytes / 1e6).toFixed(1)} MB in ${total} s from ${tried.join(", ")}.`);
  return 1;
};

const install = async (args: readonly string[]): Promise<number> => await Bun.spawn(["sudo", "apt-get", "install", "-y", ...args], { stdio: ["ignore", "inherit", "inherit"] }).exited;

if (import.meta.main) {
  const [command, ...args] = Bun.argv.slice(2);
  const download = ["install", "-y", "--download-only", ...args];
  switch (command) {
    case "update":
      process.exitCode = await fetchPackages(updateSeconds, ["update"]);
      break;
    case "download":
      process.exitCode = await fetchPackages(downloadSeconds, download);
      break;
    case "install":
      process.exitCode = (await fetchPackages(downloadSeconds, download)) || (await install(args));
      break;
    default:
      throw new Error("Usage: bun scripts/apt-get.ts <update | download <packages> | install <packages>>");
  }
}
