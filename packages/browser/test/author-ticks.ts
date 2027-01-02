import { expect, test } from "bun:test";
import { uptime } from "node:os";
import { resume, suspend } from "./hold.ts";

const clocks = () => ({ wall: Date.now(), monotonic: performance.now(), nanoseconds: Bun.nanoseconds() / 1e6, hrtime: Number(process.hrtime.bigint()) / 1e6, uptime: uptime() * 1_000 });

if (process.argv.includes("ticking")) {
  let last = clocks();
  setInterval(() => {
    const now = clocks();
    console.log(JSON.stringify(Object.fromEntries(Object.entries(now).map(([name, value]) => [name, Math.round(value - last[name as keyof typeof last])]))));
    last = now;
  }, 1_000);
} else
  test("a tick each second, with the process stopped for 10 seconds", async () => {
    const child = Bun.spawn([process.execPath, import.meta.path, "ticking"], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
    const text = new Response(child.stdout).text();
    await Bun.sleep(30_000);
    await suspend(child.pid);
    await Bun.sleep(10_000);
    await resume(child.pid);
    await Bun.sleep(5_000);
    child.kill("SIGKILL");
    const ticks: Array<Record<string, number>> = (await text).trim().split("\n").map((line) => JSON.parse(line));
    const gaps = ticks.map((tick) => tick["wall"] ?? 0).toSorted((one, other) => other - one);
    console.log(`PROBE ${process.platform} ticks ${JSON.stringify({ count: ticks.length, largest: gaps.slice(0, 4), stopped: ticks.find((tick) => tick["wall"] === gaps[0]) })}`);
    expect(gaps[0]).toBeGreaterThan(9_000);
  }, 90_000);
