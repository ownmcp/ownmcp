import { type Carrier, type Connection, loadCarrier } from "@ownmcp.dev/sqlcipher";
import { isProven, type Read } from "./proof.ts";
import type { Slot } from "./slot.ts";
import { corrupt, isDamagedPage, notADatabase, settings } from "./store-settings.ts";

declare const self: Worker;

export interface Place {
  readonly addon: string;
  readonly file: string;
  readonly key: Uint8Array;
  readonly stop: SharedArrayBuffer;
}

export type Job = { readonly _tag: "Copy" } | { readonly _tag: "Prove"; readonly slot: Slot } | { readonly _tag: "Close" };

export interface Request {
  readonly job: Job;
  readonly place: Place | undefined;
}

export type Answer =
  | { readonly _tag: "Copied"; readonly isWhole: boolean }
  | { readonly _tag: "Proven"; readonly isSound: boolean }
  | { readonly _tag: "Closed" }
  | { readonly _tag: "Failed" };

export interface Reply {
  readonly answer: Answer;
  readonly isOpen: boolean;
}

interface Opened {
  readonly carrier: Carrier;
  readonly connection: Connection;
  readonly read: Read;
  readonly stop: Int32Array;
}

class Stopped extends Error {}

const keyed = <A>(key: Uint8Array, use: () => A) => {
  try {
    return use();
  } finally {
    key.fill(0);
  }
};

const opening = ({ addon, file, key, stop }: Place): Opened => {
  const carrier = loadCarrier(addon);
  const connection = keyed(key, () => carrier.openExisting(file, key));
  const read: Read = (sql, params) => {
    const statement = carrier.prepare(connection, sql);
    try {
      return carrier.all(statement, params);
    } finally {
      carrier.finalize(statement);
    }
  };
  return { carrier, connection, read, stop: new Int32Array(stop) };
};

let opened: Opened | undefined;

const closed = () => {
  opened?.carrier.close(opened.connection);
  opened = undefined;
};

const copied = ({ read }: Opened): Answer => {
  try {
    const [row] = read("PRAGMA wal_checkpoint(PASSIVE)");
    return { _tag: "Copied", isWhole: row?.["busy"] === 0 && row["log"] === row["checkpointed"] };
  } catch {
    return { _tag: "Failed" };
  }
};

const isDamage = (cause: unknown) => typeof cause === "object" && cause !== null && "code" in cause && (cause.code === corrupt || cause.code === notADatabase);

const unsound = ({ read }: Opened): Answer => {
  try {
    const failures = read("PRAGMA cipher_integrity_check").flatMap((row) => Object.values(row));
    return failures.every((failure) => isDamagedPage(String(failure))) ? { _tag: "Proven", isSound: false } : { _tag: "Failed" };
  } catch {
    return { _tag: "Failed" };
  }
};

const proven = (at: Opened, slot: Slot): Answer => {
  copied(at);
  try {
    const isSound = isProven(at.read, slot, () => {
      if (Atomics.load(at.stop, 0) !== 0) throw new Stopped();
    });
    copied(at);
    return isSound ? { _tag: "Proven", isSound } : unsound(at);
  } catch (cause) {
    if (cause instanceof Stopped) {
      at.read("ROLLBACK");
      return { _tag: "Failed" };
    }
    const answer: Answer = isDamage(cause) ? unsound(at) : { _tag: "Failed" };
    closed();
    return answer;
  }
};

const ready = (place: Place | undefined) => {
  if (place === undefined) return opened;
  try {
    closed();
    opened = opening(place);
    for (const { set } of settings("wal")) opened.read(set);
  } catch {
    closed();
  }
  return opened;
};

const answered = ({ job, place }: Request): Answer => {
  if (job._tag === "Close") {
    if (opened !== undefined) copied(opened);
    closed();
    return { _tag: "Closed" };
  }
  const at = ready(place);
  if (at === undefined) return { _tag: "Failed" };
  return job._tag === "Copy" ? copied(at) : proven(at, job.slot);
};

self.onmessage = ({ data }: MessageEvent<Request>) => {
  const answer = answered(data);
  postMessage({ answer, isOpen: opened !== undefined } satisfies Reply);
};
