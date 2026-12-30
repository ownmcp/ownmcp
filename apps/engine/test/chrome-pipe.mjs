import { spawn } from "node:child_process";

const [file, ...args] = process.argv.slice(2);
const chrome = spawn(file, args, { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
const [, , , input, output] = chrome.stdio;
input.on("error", () => undefined);
process.stdin.pipe(input);
output.pipe(process.stdout);
process.stdin.once("end", () => chrome.kill("SIGKILL"));
chrome.once("exit", () => process.exit(0));
process.stderr.write(`${chrome.pid}\n`);
