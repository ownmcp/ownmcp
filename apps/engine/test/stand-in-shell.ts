import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const bundle = path.dirname(process.execPath);
const daemon = spawn(path.join(bundle, process.platform === "win32" ? "ownmcp-engine.exe" : "ownmcp-engine"), ["daemon"], { detached: true, stdio: "ignore", windowsHide: true });
if (daemon.pid === undefined) process.exit(1);
const record = (kind: string, pid: number) => {
  const file = path.join(bundle, kind, String(pid));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "");
  return file;
};
record("started", daemon.pid);
const shell = record("shells", process.pid);
daemon.unref();
for (const deadline = Date.now() + 30_000; fs.existsSync(shell) && Date.now() < deadline; ) Bun.sleepSync(20);
