import { readFileSync } from "node:fs";

export const dumpsOf = (pid: number | "self") => {
  const [, soft, hard] = /^Max core file size\s+(\S+)\s+(\S+)/mu.exec(readFileSync(`/proc/${pid}/limits`, "utf8")) ?? [];
  return { soft, hard, filter: Number.parseInt(readFileSync(`/proc/${pid}/coredump_filter`, "utf8"), 16) };
};
