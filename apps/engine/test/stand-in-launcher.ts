import { readFileSync } from "node:fs";

const command: ReadonlyArray<string> = JSON.parse(readFileSync(`${process.execPath}.json`, "utf8"));

const child = Bun.spawn([...command, ...process.argv.slice(2)], { stdin: "inherit", stdout: "inherit", stderr: "inherit", windowsHide: true });

process.exit(await child.exited);
