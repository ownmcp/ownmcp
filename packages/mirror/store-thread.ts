import type { Slot } from "./slot.ts";
import { type Limits, limits } from "./store-settings.ts";
import type { Answer, Job, Place, Reply, Request } from "./store-worker.ts";

const mostFailures = 3;
export const idleFor = 5_000;

const failed: Answer = { _tag: "Failed" };

export const storeWorker = () => new Worker(new URL("./store-worker.ts", import.meta.url));

export interface ThreadOptions extends Pick<Place, "addon" | "file" | "key"> {
  readonly worker?: () => Worker;
  readonly within?: Partial<Limits>;
  readonly onSilent?: () => void;
}

interface Running {
  readonly worker: Worker;
  isOpen: boolean;
  answered: ((answer: Answer) => void) | undefined;
}

export const within = <A>(answer: Promise<A>, milliseconds: number) => {
  const { promise, resolve } = Promise.withResolvers<A | undefined>();
  const timer = setTimeout(() => resolve(undefined), milliseconds);
  void answer.then(resolve);
  return promise.finally(() => clearTimeout(timer));
};

const copyOf = (key: Uint8Array) => {
  const copy = new Uint8Array(new ArrayBuffer(key.length));
  copy.set(key);
  return copy;
};

export const makeStoreThread = ({ addon, file, key, worker: started = storeWorker, within: own, onSilent }: ThreadOptions) => {
  const { answersWithin, closedWithin } = { ...limits, ...own };
  const held = copyOf(key);
  const stop = new SharedArrayBuffer(4);
  let running: Running | undefined;
  let deaths = 0;
  let failures = 0;
  let isSilent = false;
  let isClosed = false;
  let jobs: Promise<unknown> = Promise.resolve();
  let copy: Promise<Answer> | undefined;
  let proofs = 0;
  let idle: ReturnType<typeof setTimeout> | undefined;

  const start = () => {
    const next: Running = { worker: started(), isOpen: false, answered: undefined };
    next.worker.onmessage = ({ data }: MessageEvent<Reply>) => {
      next.isOpen = data.isOpen;
      if (data.answer._tag !== "Failed") deaths = 0;
      next.answered?.(data.answer);
    };
    const died = () => {
      if (running !== next) return;
      running = undefined;
      deaths += 1;
      next.answered?.(failed);
    };
    next.worker.onerror = died;
    next.worker.addEventListener("close", died);
    return next;
  };

  const sent = (at: Running, job: Job) => {
    const { promise, resolve } = Promise.withResolvers<Answer>();
    at.answered = resolve;
    const isKept = job._tag === "Close" || (job._tag === "Copy" && at.isOpen);
    const place = isKept ? undefined : { addon, file, key: copyOf(held), stop };
    at.worker.postMessage({ job, place } satisfies Request, place === undefined ? [] : [place.key.buffer]);
    return promise;
  };

  const heard = async (answer: Promise<Answer>) => {
    const silence = setTimeout(() => {
      isSilent = true;
      onSilent?.();
    }, answersWithin);
    silence.unref();
    const given = await answer;
    clearTimeout(silence);
    isSilent = false;
    return given;
  };

  const answeredCopy = async (answer: Promise<Answer>) => {
    const copy = await heard(answer);
    failures = copy._tag === "Failed" ? failures + 1 : 0;
    return copy;
  };

  const ended = async () => {
    const last = running;
    if (last === undefined) return;
    await heard(sent(last, { _tag: "Close" }));
    running = undefined;
    last.worker.terminate();
  };

  const run = async (job: Job) => {
    if (isClosed || (running === undefined && deaths >= mostFailures)) return failed;
    try {
      running ??= start();
      const answer = sent(running, job);
      return await (job._tag === "Copy" ? answeredCopy(answer) : answer);
    } catch {
      deaths += 1;
      return failed;
    } finally {
      if (!isClosed)
        idle = setTimeout(() => {
          jobs = jobs.then(ended);
        }, idleFor);
    }
  };

  const inOrder = (job: Job) => {
    const answer = jobs.then(() => {
      clearTimeout(idle);
      return run(job);
    });
    jobs = answer;
    return answer;
  };

  const copied = () => {
    copy ??= inOrder({ _tag: "Copy" }).finally(() => {
      copy = undefined;
    });
    return copy;
  };

  const provenTwice = async (job: Job) => {
    const first = await inOrder(job);
    return first._tag === "Proven" && !first.isSound ? inOrder(job) : first;
  };

  const proven = (slot: Slot) => {
    proofs += 1;
    return provenTwice({ _tag: "Prove", slot }).finally(() => {
      proofs -= 1;
    });
  };

  const close = async () => {
    if (isClosed) return;
    isClosed = true;
    held.fill(0);
    Atomics.store(new Int32Array(stop), 0, 1);
    clearTimeout(idle);
    const last = running;
    const isEnded = await within(
      jobs.then(ended).then(() => true),
      closedWithin,
    );
    if (isEnded === undefined) last?.worker.unref();
  };

  return { copied, proven, close, isProving: () => proofs > 0, isGone: () => deaths >= mostFailures || failures >= mostFailures || isSilent };
};

export type StoreThread = ReturnType<typeof makeStoreThread>;
