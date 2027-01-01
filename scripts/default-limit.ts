import { readFileSync } from "node:fs";

if (process.platform === "linux" && !readFileSync("/proc/self/cmdline", "utf8").includes("--timeout"))
  console.error("Bun ends each test after 5 s here. Use `bun run test <file>`, or pass --timeout.");
