import { stdoutPipe } from "./windows/pipe.ts";

export type Write = (bytes: Uint8Array) => Promise<void>;

const streamWrite: Write = (bytes) =>
  new Promise((resolve, reject) => {
    process.stdout.write(bytes, (error) => (error ? reject(error) : resolve()));
  });

export const stdout = (): Write => {
  process.stdout.on("error", () => undefined);
  return (process.platform === "win32" ? stdoutPipe() : undefined) ?? streamWrite;
};
