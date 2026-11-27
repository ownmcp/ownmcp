import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const bundle = path.dirname(process.execPath);
const daemon = spawn(path.join(bundle, process.platform === "win32" ? "ownmcp-engine.exe" : "ownmcp-engine"), ["daemon"], { detached: true, stdio: "ignore", windowsHide: true });
if (daemon.pid === undefined) process.exit(1);
const record = path.join(bundle, "started", String(daemon.pid));
fs.mkdirSync(path.dirname(record), { recursive: true });
fs.writeFileSync(record, "");
daemon.unref();
for (const deadline = Date.now() + 10_000; fs.existsSync(record) && Date.now() < deadline; ) Bun.sleepSync(20);
