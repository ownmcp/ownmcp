import path from "node:path";

const [addon = "", directory = "", count = "8"] = Bun.argv.slice(2);
const total = Number(count);
const gate = new SharedArrayBuffer(8);
const view = new Int32Array(gate);
const workers = Array.from({ length: total }, () => new Worker(new URL("./init-worker.ts", import.meta.url).href));
const reports = workers.map(
  (worker, index) =>
    new Promise<unknown>((resolve) => {
      worker.onmessage = ({ data }) => resolve(data);
      worker.postMessage({ addon, file: path.join(directory, `${index}.db`), key: new Uint8Array(32).fill(index + 1), value: index + 1, gate });
    }),
);
const deadline = Date.now() + 30_000;
while (Atomics.load(view, 1) < total) {
  if (Date.now() > deadline) throw new Error(`only ${Atomics.load(view, 1)} of ${total} workers reached the gate`);
  await Bun.sleep(5);
}
Atomics.store(view, 0, 1);
Atomics.notify(view, 0);
process.stdout.write(`${JSON.stringify(await Promise.all(reports))}\n`);
for (const worker of workers) worker.terminate();
