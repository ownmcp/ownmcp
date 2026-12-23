import { existsSync, writeFileSync } from "node:fs";

const { parentOf, shownWindows } = await (process.platform === "win32" ? import("./user-windows-win32.ts") : import("./user-windows-linux.ts"));

const lineages = new Map<number, ReadonlyArray<number>>();

const lineageOf = (pid: number) => {
  const known = lineages.get(pid);
  if (known !== undefined) return known;
  const line: Array<number> = [];
  for (let current: number | undefined = pid; current !== undefined && current !== 0 && !line.includes(current); current = parentOf(current)) line.push(current);
  lineages.set(pid, line);
  return line;
};

const firstSeen = ({ number, owner, details }: ReturnType<typeof shownWindows>[number], at: number) => ({ pids: lineageOf(owner), number, ...details(), seen: { from: at, until: at, samples: 0 } });

const [stop = "", within = "0", started = "", spawned = "0", leaving] = process.argv.slice(2);
const deadline = Date.now() + Number(within);
const sampled = { from: 0, until: 0, samples: 0 };
const most: Record<number, number> = {};
const windows = new Map<string, ReturnType<typeof firstSeen>>();

let left = false;
while (!left && !existsSync(stop) && Date.now() < deadline) {
  const at = Date.now() - Number(spawned);
  const shown = new Map<number, number>();
  for (const window of shownWindows()) {
    const key = `${window.number}:${window.owner}`;
    const known = windows.get(key) ?? firstSeen(window, at);
    windows.set(key, known);
    known.seen.until = at;
    known.seen.samples++;
    for (const pid of known.pids) shown.set(pid, (shown.get(pid) ?? 0) + 1);
  }
  for (const [pid, count] of shown) most[pid] = Math.max(most[pid] ?? 0, count);
  if (sampled.samples === 0) sampled.from = at;
  sampled.until = at;
  sampled.samples++;
  if (sampled.samples === 1) writeFileSync(started, "");
  left = leaving !== undefined && !shown.has(Number(leaving));
  Bun.sleepSync(20);
}
console.log(JSON.stringify({ sampled, most, windows: [...windows.values()], left }));
