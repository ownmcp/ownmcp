import { spawn } from "node:child_process";
import { createPrivateKey, sign } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { type Signer, signerOf } from "../tuf/metadata.ts";
import { type Enclave, end, start } from "./ceremony.ts";
import { offlineKey, onlineKey } from "./keys.fixture.ts";

export type Line = "registry" | "updates";
export const lines = ["registry", "updates"] as const;
export type Papers = readonly [string | undefined, string | undefined];
export type Codes = Readonly<Partial<Record<Line, string>>>;
export type Slots = readonly ["new" | "typed" | "absent", "new" | "typed" | "absent"];
type Answers = { readonly slots: Slots; readonly papers?: Papers; readonly codes?: Codes; readonly say?: string; readonly first?: string; readonly mistype?: boolean; readonly interrupt?: boolean; readonly script?: string };

export const noPapers: Papers = [undefined, undefined];

const pemOf = (key: ReturnType<typeof onlineKey>["private"]) => key.export({ format: "pem", type: "pkcs8" }).toString();

export const softEnclave: Enclave = {
  create: async (key, pem) => {
    const pair = offlineKey();
    await writeFile(key, pemOf(pair.private));
    await writeFile(pem, pair.pem);
  },
  sign: async (key, body, signature) => writeFile(signature, sign("sha256", await readFile(body), createPrivateKey(await readFile(key, "utf8")))),
};

const questions =
  /(?:Paper ([23])|The code of (registry|updates) root \d+), write this down by hand:\n\n {4}([0-9a-f ]+)\n\nPress Enter when it is on the paper\. |Type paper ([23]): |Type the code of (registry|updates) root \d+ from the sheet[^:]*: |Type yes to sign: /u;

export const runPaper = (folder: string, { slots, papers = noPapers, codes = {}, say = "yes", first, mistype = false, interrupt = false, script = path.join(import.meta.dir, "paper.sh") }: Answers) =>
  new Promise<{ readonly exitCode: number | null; readonly screen: string; readonly papers: Papers; readonly codes: Codes }>((resolve) => {
    const child = spawn("/bin/bash", [script, folder, ...slots], { stdio: ["pipe", "pipe", "pipe"] });
    const held: (string | undefined)[] = [...papers];
    const noted: Partial<Record<Line, string>> = {};
    let [screen, seen, wrong, other] = ["", 0, mistype, first];
    const typed = (text: string) => {
      const line = wrong ? text.replace(/^./u, (character) => (character === "0" ? "1" : "0")) : text;
      wrong = false;
      return line;
    };
    const answer = ([, shownPaper, shownCode, shown, askedPaper, askedCode]: RegExpExecArray) => {
      if (shownPaper !== undefined) held[Number(shownPaper) - 2] = shown;
      if (shownCode !== undefined && shown !== undefined) noted[shownCode as Line] = shown;
      if (shown !== undefined) return "";
      if (askedCode !== undefined) return typed(codes[askedCode as Line] ?? "none");
      if (askedPaper === undefined) return say;
      const text = other ?? held[Number(askedPaper) - 2] ?? "";
      other = undefined;
      return typed(text).toUpperCase();
    };
    child.stdout.on("data", (chunk: Buffer) => {
      screen += chunk.toString();
      for (let found = questions.exec(screen.slice(seen)); found !== null; found = questions.exec(screen.slice(seen))) {
        seen += found.index + found[0].length;
        if (interrupt && found[0].startsWith("Type yes")) child.kill("SIGINT");
        else child.stdin.write(`${answer(found)}\n`);
      }
    });
    child.stdin.on("error", () => undefined);
    child.stderr.on("data", (chunk: Buffer) => (screen += chunk.toString()));
    child.on("close", (exitCode) => resolve({ exitCode, screen, papers: [held[0], held[1]], codes: noted }));
  });

const updaterText = () => {
  const number = Buffer.from(crypto.getRandomValues(new Uint8Array(40)));
  return `untrusted comment: minisign public key\n${Buffer.concat([Buffer.from("Ed"), number]).toString("base64")}\n`;
};

export const keySessions = async (work: string, enclave = softEnclave) => {
  const keys = path.join(work, "mac");
  const secrets = path.join(work, "secrets");
  const gh = path.join(work, "gh");
  await mkdir(secrets, { recursive: true });
  await writeFile(gh, `#!/bin/sh\necho "$*" >> '${secrets}/calls'\ncat > '${secrets}/'"$3-$5"\n`, { mode: 0o755 });
  const online: Partial<Record<"snapshot" | "timestamp" | "releases", Signer>> = {};
  const prepare = async ({ from, newOnline = false, ...options }: { readonly from?: string; readonly newMac?: boolean; readonly newOnline?: boolean; readonly now?: number } = {}) => {
    const folder = await mkdtemp(path.join(work, "session-"));
    for (const line of lines) {
      await mkdir(path.join(folder, line));
      if (from !== undefined) for (const name of await readdir(path.join(from, line))) if (/^\d+\.(root|targets)\.json$/u.test(name)) await cp(path.join(from, line, name), path.join(folder, line, name));
      if (line === "updates" && (from === undefined || newOnline)) {
        for (const role of ["snapshot", "timestamp", "releases"] as const) {
          const pair = onlineKey();
          online[role] = pair.signer;
          await writeFile(path.join(folder, line, `${role}.pem`), pair.pem);
        }
        await writeFile(path.join(folder, line, "minisign.pub"), updaterText());
      }
    }
    await start({ folder, keys, enclave, gh, newOnline, ...options });
    return folder;
  };
  const finish = (folder: string) => end({ folder, keys, enclave });
  const secret = async (name: string) => signerOf(createPrivateKey(await readFile(path.join(secrets, name), "utf8")));
  return { prepare, finish, secrets, keys, gh, online, secret };
};
