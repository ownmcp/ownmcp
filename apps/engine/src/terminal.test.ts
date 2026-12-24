import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { enrolled, entryEngine, fixtureSite, json } from "../test/platform-engine.ts";

const main = path.join(import.meta.dir, "main.ts");

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const made = () => {
  const directory = mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "ownmcp-terminal-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
};

const printed = async (args: ReadonlyArray<string>, env: Record<string, string | undefined> = process.env) => {
  const child = Bun.spawn([process.execPath, main, "cli", ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
  return { stdout, stderr };
};

const characters = (first: number, last: number) => Array.from({ length: last - first + 1 }, (_, at) => String.fromCharCode(first + at)).join("");

const steering = [characters(0x00, 0x08), characters(0x0b, 0x1f), characters(0x7f, 0x9f), "\u061c", characters(0x200e, 0x200f), characters(0x202a, 0x202e), characters(0x2066, 0x2069)].join("");

const steeringIn = (text: string) => [...text].filter((character) => steering.includes(character));

describe("what the command line prints", () => {
  test("a message of a site with characters that steer a terminal is printed with their escapes, on one line and on several, and its JSON holds the message as it was", async () => {
    const text = `start\t${steering}\n\u009b2J\u202eend é 日本 😀`;
    const message = { id: "c-1-m1", text, sentAt: "2026-01-01T10:01:00.000Z", author: { id: "p-1", name: "Pat" }, direction: "in" };
    const site = fixtureSite(({ operation, account }) => (operation === "getConversation" ? json(200, { account, conversation: { id: "c-1", title: "Pat", messages: [message] } }) : undefined));
    const engine = await entryEngine(made, [enrolled("a")], site);
    cleanups.push(engine.stop);
    const input = path.join(made(), "input.json");
    writeFileSync(input, JSON.stringify({ id: "c-1" }));
    const call = ["tool", "call", "--tool", "get_conversation", "--account", "a", "--input", input];
    const seen = [await printed([...call, "--json"], engine.env), await printed(call, engine.env)];
    expect(seen.map(({ stdout }) => ({ steering: steeringIn(stdout), readable: stdout.includes("end é 日本 😀"), text: JSON.parse(stdout).result?.messages?.[0]?.text }))).toEqual([
      { steering: [], readable: true, text },
      { steering: [], readable: true, text },
    ]);
  }, 60_000);

  test("a refusal prints the name of a member of a recipe with its escapes", async () => {
    const directory = made();
    cpSync(path.join(import.meta.dir, "..", "..", "..", "fixtures", "site", "recipe"), directory, { recursive: true });
    const file = path.join(directory, "recipe.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), "\u001b[2J\u009b1m\u202e": 1 }));
    const { stderr } = await printed(["recipe", "validate", directory]);
    expect({ steering: steeringIn(stderr), named: stderr.includes(String.raw`recipe.json /\u001b[2J\u009b1m\u202e: `) }).toEqual({ steering: [], named: true });
  }, 60_000);
});
