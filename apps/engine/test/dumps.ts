import { readFileSync } from "node:fs";

const read = (pid: number | "self") => ({ limits: readFileSync(`/proc/${pid}/limits`, "utf8"), filter: readFileSync(`/proc/${pid}/coredump_filter`, "utf8") });

const parsed = ({ limits, filter }: ReturnType<typeof read>) => {
  const [, soft, hard] = /^Max core file size\s+(\S+)\s+(\S+)/mu.exec(limits) ?? [];
  return { soft, hard, filter: Number.parseInt(filter, 16) };
};

export const dumpsOf = (pid: number | "self") => parsed(read(pid));

export const dumpsUnlessEnded = (pid: number) => {
  try {
    const files = read(pid);
    return files.filter === "" ? undefined : parsed(files);
  } catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ESRCH")) return undefined;
    throw error;
  }
};
