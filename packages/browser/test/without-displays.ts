import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import path from "node:path";
import { withEnvironment } from "./support.ts";

export const withoutDisplays = async <A>(use: () => Promise<A>) => {
  const directory = mkdtempSync("/tmp/ownmcp-path-");
  try {
    for (const program of ["xauth", "openbox"]) {
      const installed = Bun.which(program);
      if (installed === null) throw new Error(`${program} is not installed.`);
      symlinkSync(installed, path.join(directory, program));
    }
    return await withEnvironment({ PATH: directory }, use);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};
