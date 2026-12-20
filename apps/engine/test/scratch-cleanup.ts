import { afterAll } from "bun:test";
import fs from "node:fs";
import { scratchDirectories } from "./scratch-directories.ts";

afterAll(() => {
  for (const directory of scratchDirectories) {
    try {
      fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10 });
    } catch {
      continue;
    }
  }
  scratchDirectories.clear();
});
