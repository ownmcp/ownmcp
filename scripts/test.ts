import { existsSync } from "node:fs";

const filters = process.argv.slice(2).map((argument) => (/^\.[/\\]/u.test(argument) && !existsSync(argument) ? argument.slice(2) : argument));

const tests = Bun.spawn([process.execPath, "test", "--timeout", "60000", "--parallel=4", "--path-ignore-patterns=scratch/**", ...filters], { stdio: ["inherit", "inherit", "inherit"] });

for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => tests.kill(signal));

process.exitCode = await tests.exited;
