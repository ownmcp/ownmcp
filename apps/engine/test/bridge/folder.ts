import { onTestFinished } from "bun:test";
import { scratch as removedFolder } from "../harness.ts";

type End = () => Promise<unknown>;

const open = new Map<string, Array<End>>();

export const scratch = (label: string) => {
  const ends: Array<End> = [];
  onTestFinished(async () => {
    for (const end of ends.splice(0).reverse()) await end();
  });
  const folder = removedFolder(label);
  open.set(folder, ends);
  return folder;
};

export const endsBefore = (folder: string, end: End) => {
  const ends = open.get(folder);
  if (ends === undefined) throw new Error(`${folder} is no folder of this test.`);
  ends.push(end);
};
