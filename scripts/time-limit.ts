import path from "node:path";

const attempts = 3;

const stop = async (pid: number): Promise<void> => {
  if (process.platform !== "win32") process.kill(-pid, "SIGKILL");
  else await Bun.spawn([path.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "taskkill.exe"), "/T", "/F", "/PID", String(pid)], { stdio: ["ignore", "ignore", "inherit"] }).exited;
};

const statusWithin = async (seconds: number, command: readonly string[]): Promise<number | undefined> => {
  const child = Bun.spawn([...command], { stdio: ["ignore", "inherit", "inherit"], detached: process.platform !== "win32" });
  const { promise: late, resolve } = Promise.withResolvers<undefined>();
  const timer = setTimeout(() => resolve(undefined), seconds * 1000);
  const status = await Promise.race([child.exited, late]);
  clearTimeout(timer);
  if (status === undefined && child.exitCode === null) {
    await stop(child.pid);
    await child.exited;
  }
  return status;
};

if (import.meta.main) {
  const [limit, ...command] = Bun.argv.slice(2);
  const seconds = Number(limit);
  if (!(seconds > 0) || command.length === 0) throw new Error("Usage: bun scripts/time-limit.ts <seconds> <command> [arguments]");
  const name = command.join(" ");
  let status: number | undefined;
  for (let attempt = 1; attempt <= attempts && status === undefined; attempt += 1) {
    status = await statusWithin(seconds, command);
    if (status === undefined) console.log(`::warning::${name} was not done after ${seconds} s, attempt ${attempt} of ${attempts}.`);
  }
  if (status === undefined) console.log(`::error::${name} was not done after ${attempts} attempts of ${seconds} s.`);
  process.exitCode = status ?? 1;
}
