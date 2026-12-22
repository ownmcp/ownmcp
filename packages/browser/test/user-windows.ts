import { existsSync, writeFileSync } from "node:fs";

const { owners, parentOf } = await (process.platform === "win32" ? import("./user-windows-win32.ts") : import("./user-windows-linux.ts"));

const lineages = new Map<number, ReadonlyArray<number>>();

const lineageOf = (pid: number) => {
  const known = lineages.get(pid);
  if (known !== undefined) return known;
  const line: Array<number> = [];
  for (let current: number | undefined = pid; current !== undefined && current !== 0 && !line.includes(current); current = parentOf(current)) line.push(current);
  lineages.set(pid, line);
  return line;
};

const [stop = "", within = "0", started = ""] = process.argv.slice(2);
const deadline = Date.now() + Number(within);
const seen: Record<number, number> = {};
let samples = 0;
while (!existsSync(stop) && Date.now() < deadline) {
  const shown = new Map<number, number>();
  for (const owner of owners()) for (const pid of lineageOf(owner)) shown.set(pid, (shown.get(pid) ?? 0) + 1);
  for (const [pid, count] of shown) seen[pid] = Math.max(seen[pid] ?? 0, count);
  samples++;
  if (samples === 1) writeFileSync(started, "");
  Bun.sleepSync(20);
}
console.log(JSON.stringify({ samples, seen }));
