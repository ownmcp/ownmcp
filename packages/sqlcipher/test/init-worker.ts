import { loadCarrier } from "../index.ts";

declare const self: Worker;

type Job = { readonly addon: string; readonly file: string; readonly key: Uint8Array; readonly value: number; readonly gate: SharedArrayBuffer };

self.onmessage = ({ data: { addon, file, key, value, gate } }: MessageEvent<Job>) => {
  const view = new Int32Array(gate);
  try {
    const carrier = loadCarrier(addon);
    Atomics.add(view, 1, 1);
    Atomics.wait(view, 0, 0);
    const connection = carrier.create(file, key);
    for (const sql of ["CREATE TABLE t (v INTEGER)", `INSERT INTO t (v) VALUES (${value})`]) {
      const statement = carrier.prepare(connection, sql);
      carrier.run(statement);
      carrier.finalize(statement);
    }
    carrier.close(connection);
    postMessage({ ok: true });
  } catch (cause) {
    postMessage({ ok: false, error: cause instanceof Error ? cause.message : String(cause) });
  }
};
