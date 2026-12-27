import { afterAll, beforeAll, spyOn } from "bun:test";
import path from "node:path";
import { system } from "../src/system.ts";

export const windowsPlacesHere = () => {
  if (system === "win32") return;
  const restores: (() => void)[] = [];
  beforeAll(() => {
    const join = spyOn(path.win32, "join").mockImplementation(path.join);
    const isAbsolute = spyOn(path.win32, "isAbsolute").mockImplementation(path.isAbsolute);
    restores.push(() => join.mockRestore(), () => isAbsolute.mockRestore());
  });
  afterAll(() => {
    for (const restore of restores) restore();
  });
};
