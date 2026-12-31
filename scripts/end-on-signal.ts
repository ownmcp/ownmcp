import "./default-limit.ts";

for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, (...sent: ReadonlyArray<unknown>) => {
    if (sent.length === 0) return;
    process.removeAllListeners(signal);
    process.kill(process.pid, signal);
  });
