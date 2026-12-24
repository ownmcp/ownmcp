import { afterEach, beforeEach, expect, test } from "bun:test";
import { loadSubmissions, saveSubmissions, type Stored } from "./submissions.ts";

const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

const disk = new Map<string, string>();

beforeEach(() => {
  disk.clear();
  const localStorage = {
    getItem: (key: string) => disk.get(key) ?? null,
    setItem: (key: string, value: string) => void disk.set(key, value),
    removeItem: (key: string) => void disk.delete(key),
  };
  Object.defineProperty(globalThis, "localStorage", { value: localStorage, configurable: true });
});

afterEach(() => {
  if (before === undefined) Reflect.deleteProperty(globalThis, "localStorage");
  else Object.defineProperty(globalThis, "localStorage", before);
});

const write = (index: number): Stored => ({ digest: `d${index}`, account: "alex-morgan", intentId: `i${index}`, state: "open", at: Date.now() - 1000 + index });

test("the store keeps the newest 100 open writes", () => {
  const writes = Array.from({ length: 103 }, (_, index) => write(index));
  saveSubmissions(writes);
  expect(loadSubmissions()).toEqual(writes.slice(3));
});

test("a write from another version of the app is dropped and the others stay", () => {
  saveSubmissions([write(0), write(1), write(2)]);
  for (const [key, value] of disk) disk.set(key, value.replace('"i1","state":"open"', '"i1","state":"settling"'));
  expect(loadSubmissions().map(({ intentId }) => intentId)).toEqual(["i0", "i2"]);
});

test("the store of an app without open writes is empty", () => {
  saveSubmissions([write(0)]);
  saveSubmissions([]);
  expect([...disk]).toEqual([]);
});
