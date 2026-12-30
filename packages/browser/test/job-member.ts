import path from "node:path";

const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "idle.ts")], { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" });

console.error("said on stderr");
console.log(JSON.stringify({ pid: process.pid, child: child.pid, directory: process.cwd(), given: process.argv.slice(2), marker: process.env["JOB_MARKER"] }));

for await (const line of console) console.log(line.toUpperCase());
