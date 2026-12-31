import { said } from "@ownmcp.dev/core/log";
import { Effect } from "effect";
import type { PipeEndpoint } from "../endpoint.ts";
import { patient } from "../dial.ts";
import { EndpointForeign, EndpointUnavailable, EngineAlreadyRunning, PipeBusy } from "../errors.ts";
import type { Handoff } from "../control-link.ts";
import type { Duplex } from "../session.ts";
import type { Listener } from "../socket.ts";
import { errors, flags, handleOf, win32 } from "./ffi.ts";
import { poll, pollInterval } from "./poll.ts";

type Completion = { readonly ok: true; readonly bytes: number } | { readonly ok: false; readonly error: number };

const bufferSize = 64 * 1024;

const lastCallWindow = 1_000;

export const wide = (text: string) => Buffer.from(`${text}\0`, "utf16le");

export const cell = (values: BigUint64Array) => values[0] ?? 0n;

export const readWide = (address: bigint) => {
  const length = win32().lstrlenW(address);
  const text = new Uint16Array(length);
  win32().RtlMoveMemory(text, address, BigInt(length * 2));
  return new TextDecoder("utf-16le").decode(text);
};

export const sidText = (sid: bigint) => {
  const api = win32();
  const text = new BigUint64Array(1);
  if (!api.ConvertSidToStringSidW(sid, text)) return undefined;
  try {
    return readWide(cell(text));
  } finally {
    api.LocalFree(cell(text));
  }
};

const sidOf = (process: bigint): string | undefined => {
  const api = win32();
  const token = new BigUint64Array(1);
  if (!api.OpenProcessToken(process, flags.tokenQuery, token)) return undefined;
  try {
    const user = new Uint8Array(256);
    if (!api.GetTokenInformation(cell(token), flags.tokenUser, user, user.length, new Uint32Array(1))) return undefined;
    return sidText(new DataView(user.buffer).getBigUint64(0, true));
  } finally {
    api.CloseHandle(cell(token));
  }
};

const ownerOfPipe = (handle: number) => {
  const api = win32();
  const owner = new BigUint64Array(1);
  const descriptor = new BigUint64Array(1);
  if (api.GetSecurityInfo(handle, flags.fileObject, flags.ownerSecurityInformation, owner, null, null, null, descriptor) !== 0) return undefined;
  try {
    return sidText(cell(owner));
  } finally {
    api.LocalFree(cell(descriptor));
  }
};

export const currentUserSid = () => {
  const sid = sidOf(win32().GetCurrentProcess());
  if (sid === undefined) throw new Error(`The SID of the current user is unreadable (error ${win32().GetLastError()}).`);
  return sid;
};

const ownerOfProcess = (pid: number) => {
  const api = win32();
  const process = api.OpenProcess(flags.processQueryLimitedInformation, 0, pid);
  if (process === 0n) return undefined;
  try {
    return sidOf(process);
  } finally {
    api.CloseHandle(process);
  }
};

const overlapped = (handle: number, start: (block: Uint8Array) => number): Promise<Completion> => {
  const api = win32();
  const block = new Uint8Array(32);
  const event = api.CreateEventW(null, 1, 0, null);
  new DataView(block.buffer).setBigUint64(24, event, true);
  const done = (completion: Completion) => {
    api.CloseHandle(event);
    return completion;
  };
  if (!start(block)) {
    const error = api.GetLastError();
    if (error !== errors.ioPending) return Promise.resolve(done({ ok: false, error }));
  }
  const transferred = new Uint32Array(1);
  const settled = (): Completion | undefined => {
    if (api.GetOverlappedResult(handle, block, transferred, 0)) return { ok: true, bytes: transferred[0] ?? 0 };
    const error = api.GetLastError();
    return error === errors.ioIncomplete || error === errors.lost ? undefined : { ok: false, error };
  };
  const now = settled();
  if (now !== undefined) return Promise.resolve(done(now));
  return new Promise((resolve) =>
    poll(
      () => {
        const completion = settled();
        if (completion !== undefined) resolve(done(completion));
        return completion !== undefined;
      },
      () => resolve({ ok: false, error: errors.operationAborted }),
    ),
  );
};

const pipeDuplex = (handle: number): Duplex => {
  const api = win32();
  const operations = new Set<Promise<Completion>>();
  let writes: Promise<void> = Promise.resolve();
  let closed = false;

  const track = (operation: Promise<Completion>) => {
    operations.add(operation);
    void operation.then(() => operations.delete(operation));
    return operation;
  };
  const close = async () => {
    if (closed) return;
    closed = true;
    api.CancelIoEx(handle, null);
    await Promise.all(operations);
    api.CloseHandle(handle);
  };
  const writeAll = async (chunk: Uint8Array) => {
    for (let offset = 0; offset < chunk.length; ) {
      const part = chunk.subarray(offset);
      const result = closed ? ({ ok: false, error: errors.operationAborted } as const) : await track(overlapped(handle, (block) => api.WriteFile(handle, part, part.length, null, block)));
      if (!result.ok) throw said`WriteFile failed with error ${result.error}.`;
      offset += result.bytes;
    }
  };

  const readable = new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      const buffer = new Uint8Array(bufferSize);
      const result = closed ? ({ ok: false, error: errors.operationAborted } as const) : await track(overlapped(handle, (block) => api.ReadFile(handle, buffer, buffer.length, null, block)));
      if (!result.ok) controller.close();
      else if (result.bytes > 0) controller.enqueue(buffer.subarray(0, result.bytes));
    },
    cancel: () => close(),
  });

  return {
    readable,
    write: (chunk) => {
      const next = writes.then(() => writeAll(chunk));
      writes = next.catch(() => undefined);
      return next;
    },
    destroy: () => void close(),
  };
};

export const stdoutPipe = (): Handoff | undefined => {
  const api = win32();
  const handle = api.GetStdHandle(flags.stdOutputHandle);
  if (!api.SetNamedPipeHandleState(handle, Uint32Array.of(flags.pipeNowait), null, null)) return undefined;
  const written = new Uint32Array(1);
  return async (bytes, stopped) => {
    for (let offset = 0; ; await Bun.sleep(pollInterval)) {
      stopped.throwIfAborted();
      const part = bytes.subarray(offset);
      if (!api.WriteFile(handle, part, part.length, written, null)) throw said`WriteFile failed with error ${api.GetLastError()}.`;
      offset += written[0] ?? 0;
      if (offset >= bytes.length) return;
    }
  };
};

const reasonOf = (step: string, error: number) => `${step} failed with error ${error}`;

const securityAttributes = (endpoint: PipeEndpoint) => {
  const api = win32();
  const descriptor = new BigUint64Array(1);
  if (!api.ConvertStringSecurityDescriptorToSecurityDescriptorW(wide(`O:${endpoint.owner}D:P(A;;GA;;;${endpoint.owner})(A;;GA;;;SY)`), flags.sddlRevision1, descriptor, null)) {
    return { ok: false, error: api.GetLastError() } as const;
  }
  const attributes = new Uint8Array(24);
  const view = new DataView(attributes.buffer);
  view.setUint32(0, attributes.length, true);
  view.setBigUint64(8, cell(descriptor), true);
  return { ok: true, attributes, free: () => api.LocalFree(cell(descriptor)) } as const;
};

const open = (endpoint: PipeEndpoint) =>
  win32().CreateFileW(wide(endpoint.path), flags.genericReadWrite, 0, null, flags.openExisting, flags.fileFlagOverlapped | flags.securityIdentification, 0n);

const served = Effect.fnUntraced(function* (endpoint: PipeEndpoint, handle: number) {
  const api = win32();
  const pid = new Uint32Array(1);
  const server = api.GetNamedPipeServerProcessId(handle, pid) ? ownerOfProcess(pid[0] ?? 0) : undefined;
  if (server === endpoint.owner && ownerOfPipe(handle) === endpoint.owner) return pipeDuplex(handle);
  api.CloseHandle(handle);
  return yield* new EndpointForeign({ endpoint: endpoint.path });
});

export const connectPipe = Effect.fnUntraced(function* (endpoint: PipeEndpoint) {
  const { handle, error } = handleOf(() => open(endpoint));
  if (error === undefined) return yield* served(endpoint, handle);
  if (error === errors.fileNotFound) return "absent" as const;
  if (error === errors.accessDenied) return yield* new EndpointForeign({ endpoint: endpoint.path });
  const reason = reasonOf("CreateFileW", error);
  if (error === errors.pipeBusy) return yield* new PipeBusy({ endpoint: endpoint.path, reason });
  return yield* new EndpointUnavailable({ endpoint: endpoint.path, reason });
});

const taken = Effect.fnUntraced(function* (endpoint: PipeEndpoint) {
  const duplex = yield* patient(connectPipe(endpoint));
  if (duplex === "absent") return yield* new EndpointUnavailable({ endpoint: endpoint.path, reason: "the pipe exists and refuses a new instance" });
  duplex.destroy();
  return yield* new EngineAlreadyRunning({ endpoint: endpoint.path });
});

export const listenPipe = Effect.fnUntraced(function* (endpoint: PipeEndpoint, accept: (duplex: Duplex) => void, report: (error: Error) => void) {
  const api = win32();
  if (api.LoadLibraryW(wide("user32.dll")) === 0n) yield* Effect.logWarning(`user32.dll not loaded: LoadLibraryW failed with error ${api.GetLastError()}`);
  const security = securityAttributes(endpoint);
  if (!security.ok) return yield* new EndpointUnavailable({ endpoint: endpoint.path, reason: reasonOf("ConvertStringSecurityDescriptorToSecurityDescriptorW", security.error) });
  const create = (first: boolean) =>
    api.CreateNamedPipeW(
      wide(endpoint.path),
      flags.pipeAccessDuplex | flags.fileFlagOverlapped | (first ? flags.fileFlagFirstPipeInstance : 0),
      flags.pipeRejectRemoteClients,
      flags.pipeUnlimitedInstances,
      bufferSize,
      bufferSize,
      0,
      security.attributes,
    );
  const { handle: first, error } = handleOf(() => create(true));
  if (error !== undefined) {
    security.free();
    if (error === errors.accessDenied) return yield* taken(endpoint);
    return yield* new EndpointUnavailable({ endpoint: endpoint.path, reason: reasonOf("CreateNamedPipeW", error) });
  }
  let stopped = false;
  let waiting: number | undefined = first;
  const admit = (handle: number) => {
    const duplex = pipeDuplex(handle);
    try {
      accept(duplex);
    } catch (error) {
      duplex.destroy();
      report(error instanceof Error ? error : new Error(String(error)));
    }
  };
  const serve = async () => {
    for (let handle = first; !stopped; ) {
      waiting = handle;
      const connected = await overlapped(handle, (block) => api.ConnectNamedPipe(handle, block));
      if (stopped) return;
      waiting = undefined;
      const next = handleOf(() => create(false));
      if (connected.ok || connected.error === errors.pipeConnected) admit(handle);
      else api.CloseHandle(handle);
      if (next.error !== undefined) {
        await Bun.sleep(lastCallWindow);
        if (stopped) return;
        throw said`CreateNamedPipeW failed with error ${next.error}`;
      }
      handle = next.handle;
    }
  };
  void serve();
  const listener: Listener = {
    close: () => {
      stopped = true;
      if (waiting !== undefined) {
        api.CancelIoEx(waiting, null);
        api.CloseHandle(waiting);
        waiting = undefined;
      }
      security.free();
    },
  };
  return listener;
});
