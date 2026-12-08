import path from "node:path";

const [addon = "", directory = "", count = "8"] = Bun.argv.slice(2);
const gate = new SharedArrayBuffer(4);
const workers = Array.from({ length: Number(count) }, () => new Worker(new URL("./init-worker.ts", import.meta.url).href));
const reports = workers.map(
  (worker, index) =>
    new Promise<unknown>((resolve) => {
      worker.onmessage = ({ data }) => resolve(data);
      worker.postMessage({ addon, file: path.join(directory, `${index}.db`), key: new Uint8Array(32).fill(index + 1), value: index + 1, gate });
    }),
);
await Bun.sleep(200);
Atomics.store(new Int32Array(gate), 0, 1);
Atomics.notify(new Int32Array(gate), 0);
process.stdout.write(`${JSON.stringify(await Promise.all(reports))}\n`);
for (const worker of workers) worker.terminate();
