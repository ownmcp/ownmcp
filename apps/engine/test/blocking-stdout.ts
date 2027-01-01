import fs from "node:fs";

const isFull = (error: unknown) => error instanceof Error && "code" in error && error.code === "EAGAIN";

const written = (bytes: Uint8Array) => {
  try {
    return fs.writeSync(1, bytes);
  } catch (error) {
    if (!isFull(error)) throw error;
    Bun.sleepSync(10);
    return 0;
  }
};

Object.assign(process.stdout, {
  write: (bytes: Uint8Array, done: () => void) => {
    for (let offset = 0; offset < bytes.length; ) offset += written(bytes.subarray(offset));
    done();
    return true;
  },
});
