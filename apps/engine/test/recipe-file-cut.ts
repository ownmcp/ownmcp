import fs, { type FileHandle } from "node:fs/promises";
import { Effect } from "effect";
import { copyNamed } from "./recipe-copies.ts";

const [installation = "", name = "", last = ""] = process.argv.slice(2);

let steps = 0;

const step = async (half?: () => Promise<unknown>) => {
  steps += 1;
  if (steps !== Number(last)) return;
  await half?.();
  process.kill(process.pid, "SIGKILL");
  await Promise.withResolvers<never>().promise;
};

const cutting = (handle: FileHandle) =>
  new Proxy(handle, {
    get: (target, key) => {
      if (key === "writeFile")
        return async (text: string) => {
          await step(() => target.writeFile(text.slice(0, text.length / 2)));
          return target.writeFile(text);
        };
      if (key === "sync" || key === "close")
        return async () => {
          await step();
          return target[key]();
        };
      return Reflect.get(target, key, target);
    },
  });

const { open, rename, writeFile } = fs;

Object.assign(fs, {
  open: async (...input: Parameters<typeof open>) => {
    await step();
    return cutting(await open(...input));
  },
  rename: async (...input: Parameters<typeof rename>) => {
    await step();
    return rename(...input);
  },
  writeFile: async (file: string, text: string, options: Parameters<typeof writeFile>[2]) => {
    await step(() => writeFile(file, text.slice(0, text.length / 2), options));
    return writeFile(file, text, options);
  },
});

const { writeCopy } = await import("../src/recipe-file.ts");

await Effect.runPromise(writeCopy(installation, copyNamed(name)));
