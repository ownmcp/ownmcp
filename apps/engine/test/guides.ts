import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const folder = path.join(import.meta.dir, "..", "..", "..", "docs", "guides");

export const guides = readdirSync(folder)
  .filter((name) => name.endsWith(".md"))
  .map((name) => ({ name: name.replace(/\.md$/u, ".txt"), bytes: readFileSync(path.join(folder, name)) }));

export const textOf = (name: string) => {
  const guide = guides.find((each) => each.name === name);
  if (guide === undefined) throw new Error(`docs/guides has no source of ${name}.`);
  return guide.bytes.toString("utf8");
};

const terminals = { "alias ": "darwin", "mv ": "linux", "Set-Alias ": "win32" } as const;

const terminalOf = (line: string) => Object.entries(terminals).find(([start]) => line.startsWith(start))?.[1];

const linesOf = (text: string) => text.split(/\r?\n/u).flatMap((line) => (/^ {4}\S/u.test(line) ? [line.trim()] : []));

export const commandsIn = (text: string) => linesOf(text).filter((line) => terminalOf(line) === undefined);

export const preparationIn = (text: string, platform = process.platform) => linesOf(text).filter((line) => terminalOf(line) === platform);

export const connectsAccount = (command: string) => command.startsWith("ownmcp account connect ");

export const picksWay = (command: string) => connectsAccount(command) && command.includes(" --way ");
