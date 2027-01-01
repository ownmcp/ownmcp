import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { Duration, Effect, Queue, Redacted, Semaphore, Stream } from "effect";
import { digestOf, engineWith, firstOf } from "../apps/engine/test/bridge/harness.ts";
import { chatBridge } from "../fixtures/chat/bridge.ts";
import defaultCandidate from "../fixtures/chat/candidate.ts";
import { digestHeader, sizeHeader } from "../fixtures/chat/service.ts";
import type { BridgeCase, Candidate, SentFile, Stage } from "../fixtures/chat/case.ts";
import type { Change, Connection } from "../packages/bridge-sdk/connect.ts";
import { MessageId } from "../packages/bridge-sdk/identity.ts";
import { type Bridge, ChatError, type Host } from "../packages/bridge-sdk/index.ts";
import type { Message } from "../packages/bridge-sdk/message.ts";
import { type Attachment, bounded, type DownloadRequest, DownloadStopped, type OutgoingFile } from "../packages/bridge-sdk/media.ts";
import { type PostRequest, type WriteOutcome, WriteRequestId } from "../packages/bridge-sdk/post.ts";
import { casesFolder, conformance, contractFile, probeReport, readContract, readSuites, runCase } from "./bridge-conformance.ts";
import { fileProbes } from "./bridge-conformance-files.ts";

const briefly = Duration.seconds(10);

const places = Semaphore.makeUnsafe(16);

const candidateWith = (parts: Partial<Bridge>): Candidate => ({ ...defaultCandidate, bridge: { ...chatBridge, ...parts } });

type Files = Required<Pick<Connection, "post" | "download">>;

const moving = (change: (files: Files) => Partial<Files>, around: (host: Host) => Host = (host) => host) =>
  candidateWith({ connect: (host, checkpoints) => Effect.map(chatBridge.connect(around(host), checkpoints), (connection) => ({ ...connection, ...(connection.post === undefined || connection.download === undefined ? {} : change({ post: connection.post, download: connection.download })) })) });

const reportOf = (candidate: Candidate, name?: string, longest = briefly) =>
  Effect.runPromise(Semaphore.withPermit(places, probeReport(candidate, "linked", { longest }, name === undefined ? fileProbes : fileProbes.filter((probe) => probe.name === name))));

const failing = (name: string, ...problems: ReadonlyArray<string>) => ({ lines: problems.map((problem) => `FAIL Every platform, route linked, probe ${name}: ${problem}`), failures: problems.length });

const right = { lines: [], failures: 0 };

const wholeAlone = moving(({ download }) => ({
  download: ({ resume: _, ...request }) =>
    Effect.map(download(request), ({ version: __, ...answer }) => answer),
}));

const startsAtZero = moving(({ download }) => ({ download: ({ resume: _, ...request }) => download(request) }));

const claiming = moving(({ download }) => ({
  download: ({ resume, ...request }) =>
    Effect.map(download(request), ({ version: _, size: __, sha256: ___, ...answer }) => ({ ...answer, from: resume?.from ?? 0 })),
}));

const collecting = moving(({ download }) => ({
  download: ({ resume: _, ...request }) =>
    Effect.flatMap(download(request), ({ version: __, content, ...answer }) => Effect.map(Stream.runCollect(content), (parts) => ({ ...answer, content: Stream.fromIterable(parts) }))),
}));

const withFiles = (request: PostRequest, change: (files: ReadonlyArray<OutgoingFile>) => ReadonlyArray<OutgoingFile>): PostRequest => ({ ...request, content: { ...request.content, files: change(request.content.files ?? []) } });

const withContent = (request: PostRequest, change: (file: OutgoingFile) => OutgoingFile["content"]) => withFiles(request, (files) => files.map((file) => ({ ...file, content: change(file) })));

const rejected = ({ id }: PostRequest): WriteOutcome => ({ _tag: "Rejected", request: id, reason: new ChatError.Transport({ retry: "retry" }) });

const keeping = ({ post }: Files): Pick<Files, "post"> => {
  const kept = new Map<string, WriteOutcome>();
  return {
    post: (request) =>
      Effect.suspend(() => {
        const outcome = kept.get(request.id);
        return outcome === undefined ? Effect.tap(post(request), (seen) => Effect.sync(() => kept.set(request.id, seen))) : Effect.succeed(outcome);
      }),
  };
};

const readOnce = ({ content: { files = [] } }: PostRequest) => Effect.forEach(files, ({ content }) => Stream.runDrain(content), { discard: true });

const endingAtItsSize = moving((files) => {
  const { post } = keeping(files);
  const upToItsSize = ({ size, content }: OutgoingFile) =>
    Stream.suspend(() => {
      let read = 0;
      return Stream.takeUntil(content, (part) => (read += part.byteLength) >= size);
    });
  return { post: (request) => post(withContent(request, upToItsSize)) };
});

const calmAfterALostWrite = () => {
  let isLost = false;
  const watched = (host: Host): Host => ({
    ...host,
    fetch: async (address, options) => {
      const isSending = String(address).endsWith("/send");
      try {
        const answer = await host.fetch(address, options);
        if (isSending && answer.status >= 500) isLost = true;
        return answer;
      } catch (error) {
        if (isSending) isLost = true;
        throw error;
      }
    },
  });
  return moving(({ post }) => ({ post: (request) => Effect.map(post(request), (outcome) => (isLost && outcome._tag === "Unknown" ? rejected(request) : outcome)) }), watched);
};

const sizeAsVersion = moving(({ download }) => ({
  download: ({ resume, ...request }) =>
    Effect.gen(function* () {
      const whole = yield* download(request);
      const version = String(whole.size);
      const isSame = resume?.version === version && whole.version !== undefined;
      const { sha256: _, ...answer } = isSame ? yield* download({ ...request, resume: { from: resume.from, version: whole.version } }) : whole;
      return { ...answer, version };
    }),
}));

const sendingUnderNewIds = moving(({ post }) => {
  let round = 0;
  return {
    post: (request) =>
      Effect.suspend(() => {
        const id = round === 0 ? request.id : WriteRequestId.make(`${request.id}-${round}`);
        return Effect.map(post({ ...request, id }), (outcome): WriteOutcome => {
          if (outcome._tag === "Submitted") round += 1;
          return { ...outcome, request: request.id };
        });
      }),
  };
});

const isFileServer = (address: string | URL | Request) => String(address).includes("files.invented");

const readingAhead = moving(
  () => ({}),
  (host) => ({
    ...host,
    fetch: async (address, options) => {
      if (!isFileServer(address)) return host.fetch(address, options);
      const { body, status, headers } = await host.fetch(address, { ...options, signal: null });
      if (body === null) return new Response(null, { status, headers });
      const [ahead, content] = body.tee();
      void new Response(ahead).bytes().catch(() => undefined);
      return new Response(content, { status, headers });
    },
  }),
);

const answering = (change: (headers: Headers) => void) =>
  moving(
    () => ({}),
    (host) => ({
      ...host,
      fetch: async (address, options) => {
        const answer = await host.fetch(address, options);
        if (!isFileServer(address)) return answer;
        const headers = new Headers(answer.headers);
        change(headers);
        return new Response(answer.body, { status: answer.status, headers });
      },
    }),
  );

const sizeInTheMessage = answering((headers) => {
  headers.delete(sizeHeader);
  headers.delete(digestHeader);
});

const cutAtItsLength = (stage: Stage) => async (head: string, socket: Socket) => {
  const [first = "", ...lines] = head.trimEnd().split("\r\n");
  const given = new Headers(lines.map((line): [string, string] => [line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 1).trim()]));
  const [host, range, version] = [given.get("host") ?? "", given.get("range"), given.get("if-range")];
  const answer = await fetch(stage.reach(new URL(`https://${host}${first.split(" ")[1] ?? ""}`)), { headers: { host, ...(range === null ? {} : { range }), ...(version === null ? {} : { "if-range": version }) } });
  const size = Number(answer.headers.get(sizeHeader));
  const from = answer.status === 206 ? Number(/\d+/u.exec(range ?? "")?.[0]) : 0;
  const part = from === 0 ? [] : [`content-range: bytes ${from}-${size - 1}/${size}`];
  socket.write([`HTTP/1.1 ${answer.status} OK`, "connection: close", `content-length: ${size - from}`, `etag: ${answer.headers.get("etag") ?? ""}`, ...part, "", ""].join("\r\n"));
  socket.end(await answer.bytes());
};

const sizeAsLength: Candidate = {
  ...answering((headers) => headers.set(sizeHeader, headers.get("content-range")?.split("/")[1] ?? headers.get("content-length") ?? "")),
  stage: (start) =>
    Effect.gen(function* () {
      const stage = yield* defaultCandidate.stage(start);
      const respond = cutAtItsLength(stage);
      const server = yield* Effect.acquireRelease(
        Effect.promise(async () => {
          const listening = createServer((socket) => {
            let head = "";
            socket.on("error", () => socket.destroy());
            socket.on("data", (part) => {
              head += part.toString();
              if (head.endsWith("\r\n\r\n")) void respond(head, socket);
            });
          });
          const ready = Promise.withResolvers<void>();
          listening.listen(0, "127.0.0.1", () => ready.resolve());
          await ready.promise;
          return listening;
        }),
        (listening) => Effect.sync(() => void listening.close()),
      );
      const { port } = server.address() as AddressInfo;
      return { ...stage, reach: (address) => (isFileServer(address) ? `http://127.0.0.1:${port}${address.pathname}` : stage.reach(address)) };
    }),
};

const longPolling = (): Candidate => {
  let polls = 0;
  const poll = (news: Queue.Dequeue<void>) => Effect.acquireUseRelease(Effect.sync(() => void (polls += 1)), () => Effect.andThen(Queue.clear(news), Queue.take(news)), () => Effect.sync(() => void (polls -= 1)));
  return {
    ...candidateWith({
      connect: (host, checkpoints) =>
        Effect.gen(function* () {
          const connection = yield* chatBridge.connect(host, checkpoints);
          const news = yield* Queue.unbounded<void>();
          yield* Effect.forkScoped(Effect.forever(Effect.andThen(Effect.sleep("300 millis"), poll(news))));
          return { ...connection, events: Stream.tap(connection.events, ({ _tag }) => (_tag === "Batch" ? Effect.asVoid(Queue.offer(news, undefined)) : Effect.void)) };
        }),
    }),
    stage: (start) => Effect.map(defaultCandidate.stage(start), (stage) => ({ ...stage, open: () => stage.open() + polls })),
  };
};

const oneByOne = moving(({ post }) => {
  const turn = Semaphore.makeUnsafe(1);
  return { post: (request) => Semaphore.withPermit(turn, post(request)) };
});

const renamingUploads = (rename: (upload: string) => string) => (host: Host): Host => ({
  ...host,
  fetch: (address, options) => {
    const url = new URL(String(address));
    const upload = url.searchParams.get("upload");
    if (upload !== null) url.searchParams.set("upload", rename(upload));
    const body = options?.body;
    return host.fetch(url, url.pathname === "/send" && typeof body === "string" ? { ...options, body: body.replaceAll(/"upload":"([^"]*)"/gu, (_, named: string) => `"upload":"${rename(named)}"`) } : options);
  },
});

const sharedUpload = moving(() => ({}), renamingUploads((upload) => upload.slice(-1)));

const byFileName = () => {
  const names = new Map<string, string>();
  return moving(
    ({ post }) => ({
      post: (request) =>
        Effect.suspend(() => {
          for (const [index, { name }] of (request.content.files ?? []).entries()) names.set(`${request.id}-${index}`, name);
          return post(request);
        }),
    }),
    renamingUploads((upload) => names.get(upload) ?? upload),
  );
};

const readTwiceInTurn = moving(({ post }) => {
  const turn = Semaphore.makeUnsafe(1);
  return { post: (request) => Semaphore.withPermit(turn, Effect.matchEffect(readOnce(request), { onFailure: () => Effect.succeed(rejected(request)), onSuccess: () => post(request) })) };
});

const uploadInTurn = candidateWith({
  connect: (host, checkpoints) =>
    Effect.gen(function* () {
      let last = Promise.resolve();
      let uploaded: () => void = () => undefined;
      const slow: Host = {
        ...host,
        fetch: async (address, options) => {
          if (!String(address).endsWith("/send")) return host.fetch(address, options);
          uploaded();
          const answer = await host.fetch(address, options);
          await Bun.sleep(300);
          return answer;
        },
      };
      const connection = yield* chatBridge.connect(slow, checkpoints);
      const { post } = connection;
      if (post === undefined) return connection;
      return {
        ...connection,
        post: (request: PostRequest) =>
          Effect.gen(function* () {
            const before = last;
            const { promise, resolve } = Promise.withResolvers<void>();
            last = promise;
            yield* Effect.promise(() => before);
            uploaded = resolve;
            return yield* Effect.ensuring(post(request), Effect.sync(() => resolve()));
          }),
      };
    }),
});

const oneOutcome = moving(({ post }) => {
  let last: WriteOutcome | undefined;
  return { post: (request) => Effect.suspend(() => (last === undefined ? Effect.tap(post(request), (outcome) => Effect.sync(() => void (last = outcome))) : Effect.succeed({ ...last, request: request.id }))) };
});

const unlimited = Number.MAX_SAFE_INTEGER;

const statedLimit = moving(({ download }) => ({
  download: (request) =>
    Effect.flatMap(download({ ...request, maxBytes: unlimited }), (answer) => (answer.size !== undefined && answer.size > request.maxBytes ? Effect.fail(new DownloadStopped({ reason: "limit" })) : Effect.succeed(answer))),
}));

const limitFromZero = moving(({ download }) => ({
  download: (request) =>
    Effect.map(download({ ...request, maxBytes: unlimited }), ({ content, ...answer }) => ({ ...answer, content: content.pipe(bounded({ maxBytes: request.maxBytes, attachment: { id: "file-1" } })) })),
}));

const limitByHand = moving(({ download }) => ({
  download: (request) =>
    Effect.flatMap(download({ ...request, maxBytes: unlimited }), (answer) => {
      const above = Effect.fail(new DownloadStopped({ reason: "limit" }));
      if (answer.size !== undefined && answer.size > request.maxBytes) return above;
      let read = 0;
      return Effect.succeed({ ...answer, content: Stream.mapEffect(answer.content, (part) => ((read += part.byteLength) > request.maxBytes ? above : Effect.succeed(part))) });
    }),
}));

const submitted = 'post answered {"_tag":"Submitted","request":"write-1"}';

const repeatable = 'post answered {"_tag":"Rejected","request":"write-1","reason":{"_tag":"Transport","retry":"retry"}}';

const sentAnyway = (when: string) => [`${when}: ${submitted}, and only Rejected is right`, `${when}: the service has 1 messages, and only 0 is right`];

const wrongAnswers = (first: string) => [first, `the same request after ${first}`].map((when) => `${when}: ${repeatable}, and only Unknown is right`);

const aboveTheLimit = (where = "") => `a file of 300 bytes${where} with maxBytes 200: the download ended with success after 300 bytes, and only DownloadStopped interrupted or limit is right`;

const wholeWithoutASize = "the bridge gives no size with the bytes, and the check then sends a wrong one only with a size in the message";

const wrongBridges: ReadonlyArray<readonly [string, string, Candidate, ReadonlyArray<string>]> = [
  ["ends a file once it has its size", "upload-that-stops-at-its-end", endingAtItsSize, sentAnyway("a file that stops after its last chunk")],
  ["posts the first file alone", "upload-whose-second-file-stops", moving(({ post }) => ({ post: (request) => post(withFiles(request, (files) => files.slice(0, 1))) })), sentAnyway("two files, and the second one stops")],
  ["calls a write with the status 502 unsent", "upload-with-the-status-502", calmAfterALostWrite(), wrongAnswers("the status 502")],
  ["calls a write with a cut connection unsent", "upload-with-a-cut-connection", calmAfterALostWrite(), wrongAnswers("a cut connection")],
  ["ignores maxBytes", "download-above-the-limit", moving(({ download }) => ({ download: (request) => download({ ...request, maxBytes: unlimited }) })), [aboveTheLimit(), aboveTheLimit(" from byte 100 on"), aboveTheLimit(" without a stated size"), aboveTheLimit(" without a stated size from byte 100 on")]],
  ["checks maxBytes against a stated size alone", "download-above-the-limit", statedLimit, [aboveTheLimit(" without a stated size"), aboveTheLimit(" without a stated size from byte 100 on")]],
  ["counts maxBytes from 0 after a start in the middle", "download-above-the-limit", limitFromZero, [aboveTheLimit(" from byte 100 on"), aboveTheLimit(" without a stated size from byte 100 on")]],
  ["counts maxBytes from 0 after it has checked a stated size", "download-above-the-limit", limitByHand, [aboveTheLimit(" without a stated size from byte 100 on")]],
  ["takes the size for a version", "download-of-a-changed-file", sizeAsVersion, ["a changed file of the same size from byte 100 on: OwnMCP holds 300 bytes, and they are not the 300 bytes of the file", "a changed file of the same size from byte 100 on: from is 100, and only 0 is right", "a changed file of the same size from byte 100 on: version is 300, and the bytes have changed since 300"]],
  ["sends an accepted post again", "upload-again-after-its-answer", sendingUnderNewIds, ["the same request after an accepted post: the service has 2 messages, and only 1 is right"]],
  ["reads a dropped download to its end", "download-that-is-dropped", readingAhead, ["a download that ends in its middle: 1 requests are open 3 s after its end, and only 0 is right"]],
];

describe.concurrent("a file that moves through a bridge", () => {
  test.each(wrongBridges)("fails if the bridge %s", async (_, name, candidate, problems) => {
    expect(await reportOf(candidate, name)).toEqual(failing(name, ...problems));
  });

  test.each([
    ["the place in its message", sharedUpload],
    ["its file", byFileName()],
  ] as const)("fails if two posts at the same time share an upload that has the name of %s", async (_, candidate) => {
    const name = "upload-during-another-one";
    const { lines, failures } = await reportOf(candidate, name);
    expect(failures).toBe(1);
    expect(lines[0]).toStartWith(`FAIL Every platform, route linked, probe ${name}: a post that another one overtakes: the service holds {"operation":"post"`);
    expect(lines[0]).toContain(digestOf(new TextEncoder().encode(["d", "b", "c"].map((letter) => letter.repeat(100)).join(""))));
  });

  test.each([
    ["sends both side by side", defaultCandidate],
    ["sends one post at a time", oneByOne],
    ["sends one post at a time and reads each file twice", readTwiceInTurn],
    ["uploads in turn and waits for the answers side by side", uploadInTurn],
  ] as const)("goes to its own message if the bridge %s", async (_, candidate) => {
    expect(await reportOf(candidate, "upload-during-another-one", Duration.seconds(4))).toEqual(right);
  });

  test("has an outcome of its own after an earlier post", async () => {
    const name = "upload-after-another-one";
    const { lines, failures } = await reportOf(oneOutcome, name);
    expect(await reportOf(defaultCandidate, name)).toEqual(right);
    expect(failures).toBe(3);
    expect(lines[0]).toStartWith(`FAIL Every platform, route linked, probe ${name}: the second of two posts: the service holds {"operation":"post"`);
    expect(lines.slice(1)).toEqual(failing(name, "two posts: the service has 1 messages, and only 2 is right", "post write-2: the service accepted it, and no PostLinked and no MessageCreated arrived").lines);
  });

  test("closes a dropped download, and a long poll that stays open is none", async () => {
    expect(await reportOf(longPolling(), "download-that-is-dropped")).toEqual(right);
  });

  test("holds what was checked if a bridge reads it twice, and a second reading that stops is no end", async () => {
    const name = "upload-whose-second-reading-stops";
    const careless = moving(({ post }) => ({
      post: (request) =>
        Effect.andThen(
          Effect.ignore(readOnce(request)),
          post(withContent(request, ({ content }) => Stream.catchTag(content, "FileStopped", () => Stream.empty))),
        ),
    }));
    const { lines, failures } = await reportOf(careless, name);
    expect(failures).toBe(1);
    expect(lines[0]).toStartWith(`FAIL Every platform, route linked, probe ${name}: a file whose second reading stops: the service holds {"operation":"post"`);
  });

  test("goes on in the middle with the same version, and a whole file is not its rest", async () => {
    const name = "download-from-the-middle";
    const again = moving(({ download }) => ({ download: ({ resume, ...request }) => Effect.map(download(request), (answer) => ({ ...answer, from: resume?.from ?? 0 })) }));
    const at = "an unchanged file from byte 100 on";
    expect(await reportOf(defaultCandidate, name)).toEqual(right);
    expect(await reportOf(again, name)).toEqual(failing(name, `${at}: size is 300, and the file has 400 bytes`, `${at}: the service saw 0 requests for a range, and only 1 is right`));
  });

  test("starts at 0 once its version has changed, and new bytes do not follow old ones", async () => {
    const name = "download-of-a-changed-file";
    const appending = moving(({ download }) => ({
      download: (request) =>
        Effect.map(download(request), ({ size: _, sha256: __, ...answer }) => ({ ...answer, from: request.resume?.from ?? 0 })),
    }));
    const at = "a changed file from byte 100 on";
    expect(await reportOf(defaultCandidate, name)).toEqual(right);
    expect(await reportOf(appending, name)).toEqual(failing(name, `${at}: from is 100 with the version version-2, and resume has version-1`, "a changed file of the same size from byte 100 on: from is 100 with the version version-3, and resume has version-1"));
  });

  test("starts at 0 with a library for whole files alone, and such a bridge claims nothing else", async () => {
    const name = "download-with-an-unknown-version";
    const at = "a file from byte 100 on, with a version that the bridge never gave";
    expect(await Promise.all([defaultCandidate, wholeAlone, startsAtZero].map((candidate) => reportOf(candidate, name)))).toEqual([{ ...right }, { ...right }, { ...right }]);
    expect(await reportOf(claiming, name)).toEqual(failing(name, `${at}: from is 100 with the version undefined, and resume has a version that nobody gave`));
  });

  test("stops with fewer or more bytes than its size, also from the middle", async () => {
    const name = "download-of-another-size";
    const recounted = (bound?: (request: Pick<DownloadRequest, "maxBytes" | "attachment">, from: number) => ReturnType<typeof bounded>, statesIt = true) =>
      moving(({ download }) => ({
        download: (request) =>
          Effect.map(download(request), ({ size, sha256: _, content, ...answer }) => {
            const all = Stream.catchTag(content, "DownloadStopped", () => Stream.empty);
            return { ...answer, ...(statesIt && size !== undefined ? { size } : {}), content: bound === undefined ? all : all.pipe(bound(request, answer.from)) };
          }),
      }));
    const rightEnds = { fewer: "DownloadStopped interrupted or a lost connection", more: "DownloadStopped interrupted or limit or the 300 bytes of the size" };
    const endedWith = (sends: "fewer" | "more", of: string, from: number, end: string) => `${sends} bytes than ${of}, from byte ${from} on: the download ended with ${end}, and only ${rightEnds[sends]} is right`;
    const bytesOf = (sends: "fewer" | "more") => (sends === "fewer" ? 250 : 400);
    const ended = (sends: "fewer" | "more", of: string, from: number) => endedWith(sends, of, from, `size is 300, and the file has ${bytesOf(sends)} bytes`);
    const both = (of: string, from: number) => [ended("fewer", of, from), ended("more", of, from)];
    const [inTheMessage, atTheProvider] = ["the size", "the size that only the provider states"];
    const [all, fromTheMiddle, fromTheMessage] = await Promise.all([recounted(), recounted((request) => bounded(request)), recounted((request, from) => bounded({ ...request, from }))].map((candidate) => reportOf(candidate, name)));
    expect(await reportOf(defaultCandidate, name)).toEqual(right);
    expect(all).toEqual(failing(name, ...[0, 100].flatMap((from) => [...both(inTheMessage, from), ...both(atTheProvider, from)])));
    expect(fromTheMiddle).toEqual(failing(name, ...both(atTheProvider, 0), ended("more", inTheMessage, 100), ...both(atTheProvider, 100)));
    expect(fromTheMessage).toEqual(failing(name, ...both(atTheProvider, 0), ...both(atTheProvider, 100)));
    const silent = failing(name, ...[0, 100].flatMap((from) => (["fewer", "more"] as const).map((sends) => endedWith(sends, inTheMessage, from, `success after ${bytesOf(sends)} bytes`))));
    expect(await reportOf(recounted(undefined, false), name)).toEqual({ ...silent, lines: [...silent.lines, `not declared: Every platform, route linked, probe ${name}: ${wholeWithoutASize}`] });
  });

  test("may break or be cut at its size if the size is the length of the body", async () => {
    expect(await reportOf(sizeAsLength, "download-of-another-size")).toEqual(right);
  });

  test("arrives in three chunks as equal bytes in one message", async () => {
    const name = "upload-in-three-chunks";
    const reversing = moving(({ post }) => ({
      post: (request) => post(withContent(request, ({ content }) => Stream.unwrap(Effect.map(Stream.runCollect(content), (parts) => Stream.fromIterable([...parts].toReversed(), { chunkSize: 1 }))))),
    }));
    expect(await reportOf(defaultCandidate, name)).toEqual(right);
    const { lines, failures } = await reportOf(reversing, name);
    expect(failures).toBe(1);
    expect(lines[0]).toStartWith('FAIL Every platform, route linked, probe upload-in-three-chunks: a file in 3 chunks: the service holds {"operation":"post"');
  });

  test("sends no message if it stops before its end", async () => {
    const name = "upload-that-stops";
    const hasty = moving(({ post }) => ({ post: (request) => post(withContent(request, ({ content }) => Stream.catchTag(content, "FileStopped", () => Stream.empty))) }));
    expect(await reportOf(defaultCandidate, name)).toEqual(right);
    expect(await reportOf(hasty, name)).toEqual(failing(name, ...sentAnyway("a file that stops in its second chunk")));
  });

  test("is sent once if the answer is lost, also when the same request comes again", async () => {
    const name = "upload-with-a-lost-answer";
    const forgetful = moving(({ post }) => {
      let asked = 0;
      return { post: (request) => Effect.map(post({ ...request, id: WriteRequestId.make(`other-${(asked += 1)}`) }), (outcome) => ({ ...outcome, request: request.id })) };
    });
    const at = "the same request after a lost answer";
    expect(await reportOf(defaultCandidate, name)).toEqual(right);
    expect(await reportOf(forgetful, name)).toEqual(failing(name, `${at}: ${submitted}, and only Unknown is right`, `${at}: the service has 2 messages, and only 1 is right`, "post write-1: the service accepted it, and no PostLinked and no MessageCreated arrived"));
  });
});

type Named = (file: Attachment, index: number) => string;

const namingFiles = (named: Named, nameOf = (id: string) => id) => {
  const inMessage = (message: Message): Message => (message.contentState === "normal" ? { ...message, attachments: message.attachments.map((file, index) => ({ ...file, id: named(file, index) })) } : message);
  const inChange = (change: Change): Change => (change._tag === "MessageCreated" ? { ...change, message: inMessage(change.message) } : change);
  return candidateWith({
    connect: (host, checkpoints) =>
      Effect.map(chatBridge.connect(host, checkpoints), ({ events, fetchMessage, download, ...connection }) => ({
        ...connection,
        events: Stream.map(events, (event) => (event._tag === "Batch" ? { ...event, changes: event.changes.map(inChange) } : event)),
        ...(fetchMessage === undefined ? {} : { fetchMessage: (thread, id) => Effect.map(fetchMessage(thread, id), inMessage) }),
        ...(download === undefined ? {} : { download: (request) => download({ ...request, attachment: { ...request.attachment, id: nameOf(request.attachment.id) } }) }),
      })),
  });
};

describe.concurrent("a bridge that gives its files ids of its own", () => {
  const own = "own-";
  const ownIds = namingFiles(({ id }) => `${own}${id}`, (id) => (id.startsWith(own) ? id.slice(own.length) : "a file that nobody sent"));

  const files = ["file-1", "file-2"].map((id) => ({ id }));
  const message = { id: "message-1", thread: "chat-1", timestamp: "2026-12-01T10:00:00.000Z", contentState: "normal", author: { id: "person-2", isSelf: false }, text: "Two invented files", mentions: [], attachments: files };
  const twice: BridgeCase = {
    id: "two-files-twice",
    rule: "Every message has its `thread`, in every state.",
    self: "person-1",
    starts: "linked",
    changeKinds: ["MessageCreated"],
    steps: [
      { service: { _tag: "MessageSent", message: { chat: "chat-1", id: "message-1", at: message.timestamp, from: "person-2", mine: false, text: message.text, files } } },
      { change: { _tag: "MessageCreated", message }, source: "live" },
      { engine: { _tag: "FetchMessage", chat: "chat-1", message: "message-1" } },
      { answer: message },
    ],
  };
  const problemsOf = async (candidate: Candidate) => (await Effect.runPromise(runCase(candidate, twice, "linked", briefly))).problems;

  test("passes every probe and every case with a file", async () => {
    const whatsapp = readSuites(casesFolder).filter(({ platform }) => platform === "WhatsApp");
    const report = Effect.runPromise(Semaphore.withPermit(places, conformance(ownIds, readContract(readFileSync(contractFile, "utf8")), whatsapp, { only: ["WhatsApp"], now: Date.parse("2026-12-30T00:00:00Z"), longest: briefly })));
    expect({ probes: await reportOf(ownIds), problems: await problemsOf(ownIds), failures: (await report).failures }).toEqual({ probes: right, problems: [], failures: 0 });
  });

  test("gets the locator of its file back in every probe", async () => {
    const located = candidateWith({
      connect: (host, checkpoints) =>
        Effect.map(chatBridge.connect(host, checkpoints), ({ events, download, ...connection }) => {
          const inChange = (change: Change): Change => {
            if (change._tag !== "MessageCreated" || change.message.contentState !== "normal") return change;
            return { ...change, message: { ...change.message, attachments: change.message.attachments.map((file) => ({ ...file, locator: Redacted.make(`place of ${file.id}`) })) } };
          };
          return {
            ...connection,
            events: Stream.map(events, (event) => (event._tag === "Batch" ? { ...event, changes: event.changes.map(inChange) } : event)),
            ...(download === undefined ? {} : { download: (request) => download({ ...request, attachment: { ...request.attachment, id: request.attachment.locator === undefined ? "a file without its place" : Redacted.value(request.attachment.locator).slice("place of ".length) } }) }),
          };
        }),
    });
    expect(await reportOf(located)).toEqual(right);
  });

  test("fails if a file has another id the next time", async () => {
    let round = 0;
    expect(await problemsOf(namingFiles(() => `own-${(round += 1)}`))).toEqual(['step 4: answer.answer.attachments[0].id: expected "own-1", got "own-3"', 'step 4: answer.answer.attachments[1].id: expected "own-2", got "own-4"']);
  });

  test("fails if two files of a message share an id", async () => {
    expect(await problemsOf(namingFiles(() => "own"))).toEqual(['step 2: arrived.change.message.attachments[1].id: expected "another id than \\"own\\"", got "own"']);
  });
});

describe.concurrent("the report about files", () => {
  const left = (name: string, why: string) => `not declared: Every platform, route linked, probe ${name}: ${why}`;
  const { capabilities } = chatBridge;
  const { descriptor } = capabilities;
  const downloads = fileProbes.filter(({ needs }) => needs === "download").map(({ name }) => name);
  const uploads = fileProbes.filter(({ needs, applies }) => needs === "post" && applies === undefined).map(({ name }) => name);

  test("names what a bridge for whole files leaves out, and passes it", async () => {
    const unversioned = "the bridge gives no version of a file, and OwnMCP then never asks it to go on";
    const whole = { lines: [left("download-from-the-middle", unversioned), left("download-of-a-changed-file", unversioned), left("download-of-another-size", `from the middle, ${unversioned}`), left("download-above-the-limit", `from the middle, ${unversioned}`)], failures: 0 };
    expect(await Promise.all([wholeAlone, collecting].map((candidate) => reportOf(candidate)))).toEqual([{ ...whole }, { ...whole }]);
    expect(await reportOf(startsAtZero)).toEqual({ lines: [left("download-from-the-middle", "the bridge starts at 0 again, although the version is the same")], failures: 0 });
  });

  test("leaves out a wrong size that no bridge can see, and a limit without a size that the service states", async () => {
    const stating: Candidate = {
      ...defaultCandidate,
      stage: (start) => Effect.map(defaultCandidate.stage(start), (stage) => ({ ...stage, play: (happening) => stage.play(happening._tag === "FileHeld" ? (({ unstated: _, ...held }) => held)(happening) : happening) })),
    };
    expect(await reportOf(sizeInTheMessage)).toEqual({ lines: [left("download-of-another-size", wholeWithoutASize)], failures: 0 });
    expect(await reportOf(stating, "download-above-the-limit")).toEqual({ lines: [left("download-above-the-limit", "the bridge gives a size after FileHeld with unstated")], failures: 0 });
  });

  test("passes one that reads each file twice, and one that keeps each outcome", async () => {
    const careful = moving(({ post }) => ({ post: (request) => Effect.matchEffect(readOnce(request), { onFailure: () => Effect.succeed(rejected(request)), onSuccess: () => post(request) }) }));
    expect(await Promise.all([defaultCandidate, careful, moving(keeping)].map((candidate) => reportOf(candidate)))).toEqual([{ ...right }, { ...right }, { ...right }]);
  });

  test("names each probe that a bridge without files leaves out, and passes it", async () => {
    const { limits } = descriptor;
    if (limits === undefined) throw new Error("the invented bridge has limits");
    const allowing = (filesPerMessage: number) => candidateWith({ capabilities: { ...capabilities, descriptor: { ...descriptor, capabilities: descriptor.capabilities.filter((operation) => operation !== "download"), limits: { ...limits, filesPerMessage } } } });
    const bare = allowing(0);
    expect(await reportOf(bare)).toEqual({ lines: [...downloads.map((name) => left(name, "capabilities.json leaves out download")), ...uploads.map((name) => left(name, "capabilities.json allows 0 files in a message"))], failures: 0 });
    expect(await reportOf(allowing(1), "upload-of-two-files")).toEqual({ lines: [left("upload-of-two-files", "capabilities.json allows 1 file in a message")], failures: 0 });
  });

  test("is a part of the whole run and of its count of failures", async () => {
    const suites = readSuites(casesFolder).filter(({ platform }) => platform === "E-mail");
    const { lines, failures } = await Effect.runPromise(conformance(claiming, readContract(readFileSync(contractFile, "utf8")), suites, { only: ["E-mail"], now: Date.parse("2026-12-30T00:00:00Z"), longest: briefly }));
    expect(lines.filter((line) => line.startsWith("FAIL"))).toEqual(failing("download-with-an-unknown-version", "a file from byte 100 on, with a version that the bridge never gave: from is 100 with the version undefined, and resume has a version that nobody gave").lines);
    expect(failures).toBe(1);
  });
});

describe.concurrent("a service that takes a text or a file", () => {
  const { capabilities } = chatBridge;
  const { limits } = capabilities.descriptor;
  if (limits === undefined) throw new Error("the invented bridge has limits");
  const name = "text-beside-a-file";
  const saying = ({ bridge }: Candidate) => candidateWith({ connect: bridge.connect, capabilities: { ...capabilities, descriptor: { ...capabilities.descriptor, limits: { ...limits, fileWithoutText: true } } } });
  const hasBoth = ({ content: { text, files = [] } }: PostRequest) => files.length > 0 && text !== "";
  const invalid = ({ id }: PostRequest): WriteOutcome => ({ _tag: "Rejected", request: id, reason: new ChatError.InvalidRequest({}) });
  const choosy = moving(({ post }) => ({ post: (request) => (hasBoth(request) ? Effect.succeed(invalid(request)) : post(request)) }));
  const everyProbe = (candidate: Candidate) => Effect.runPromise(Semaphore.withPermit(places, probeReport(candidate, "linked", { longest: briefly })));

  test("passes every probe if the file of the bridge says so, and fails otherwise", async () => {
    const [said, unsaid] = await Promise.all([everyProbe(saying(choosy)), everyProbe(choosy)]);
    expect(said).toEqual(right);
    const failed = [...new Set(unsaid.lines.filter((line) => line.startsWith("FAIL")).map((line) => /probe ([^:]+):/u.exec(line)?.[1]))];
    expect(failed.toSorted()).toEqual([...fileProbes.filter(({ needs, applies }) => needs === "post" && applies === undefined).map((probe) => probe.name), "end-during-an-upload", "calls-after-the-end"].toSorted());
  });

  test("gets no part of a post with both", async () => {
    const late = moving(({ post }) => ({ post: (request) => (hasBoth(request) ? Effect.as(Effect.orDie(readOnce(request)), invalid(request)) : post(request)) }));
    const vague = moving(({ post }) => ({ post: (request) => (hasBoth(request) ? Effect.succeed(rejected(request)) : post(request)) }));
    const when = "a text beside a file";
    expect(await reportOf(saying(late), name)).toEqual(failing(name, `${when}: the bridge read the file 1 times, and only 0 is right`));
    expect(await reportOf(saying(vague), name)).toEqual(failing(name, `${when}: the reason is {"_tag":"Transport","retry":"retry"}, and only InvalidRequest is right`));
    const { lines, failures } = await reportOf(saying(defaultCandidate), name);
    expect(failures).toBe(3);
    expect(lines[0]).toEndWith(", and only Rejected is right");
    expect(lines[1]).toEndWith(`${when}: the service has 1 messages, and only 0 is right`);
  });
});

describe.concurrent("a service that keeps no type of a file", () => {
  const untyped = (change: Partial<SentFile> = {}): Candidate => ({
    ...defaultCandidate,
    stage: (start) =>
      Effect.map(defaultCandidate.stage(start), (stage) => ({
        ...stage,
        lastWrite: () => {
          const write = stage.lastWrite();
          return write?.files === undefined ? write : { ...write, files: write.files.map((file) => ({ ...file, contentType: "application/octet-stream", ...change })) };
        },
      })),
  });
  const typed = ["upload-in-three-chunks", "upload-of-two-files", "upload-whose-second-reading-stops", "upload-after-another-one", "upload-during-another-one"];
  const failedIn = ({ lines }: { readonly lines: ReadonlyArray<string> }) => [...new Set(lines.filter((line) => line.startsWith("FAIL")).map((line) => /probe ([^:]+):/u.exec(line)?.[1]))].toSorted();

  test("passes if the candidate names it, and the report says what the check leaves out", async () => {
    const [named, unnamed] = await Promise.all([reportOf({ ...untyped(), without: ["file types"] }), reportOf(untyped())]);
    const why = "the candidate is without file types, so the check compares the name, the size and the SHA-256 of a sent file and leaves out its type";
    expect(named).toEqual({ lines: ["upload-in-three-chunks", "upload-of-two-files"].map((probe) => `not declared: Every platform, route linked, probe ${probe}: ${why}`), failures: 0 });
    expect(failedIn(unnamed)).toEqual(typed.toSorted());
  });

  test("fails if a file has another name, size or digest", async () => {
    const wrong = await Promise.all([{ name: "file" }, { size: 1 }, { sha256: "0".repeat(64) }].map((change) => reportOf({ ...untyped(change), without: ["file types"] })));
    expect(wrong.map(failedIn)).toEqual([typed.toSorted(), typed.toSorted(), typed.toSorted()]);
  });
});

describe.concurrent("the invented bridge", () => {
  const withFile = (bridge: Bridge) =>
    Effect.gen(function* () {
      const stage = yield* defaultCandidate.stage({ self: "person-1", starts: "linked", route: "linked" });
      const engine = yield* engineWith({ bridge, account: "account-1", route: "linked", reach: stage.reach, session: stage.session });
      yield* engine.connect;
      yield* firstOf(engine);
      yield* stage.play({ _tag: "FileHeld", id: "file-1", host: "media-invented-1", content: "An invented drawing", version: "version-1" });
      const request = { source: { thread: engine.address("chat-1"), messageId: MessageId.make("message-1") }, attachment: { id: "file-1" }, maxBytes: 100 };
      return { engine, stage, request };
    });

  test("calls a cut server of files a lost connection, and an address that OwnMCP refuses forbidden", async () => {
    const cut: Bridge = { ...chatBridge, connect: (host, checkpoints) => chatBridge.connect({ ...host, fetch: (address, options) => (isFileServer(address) ? Promise.reject(new TypeError("the connection was cut")) : host.fetch(address, options)) }, checkpoints) };
    const outside = Effect.flatMap(withFile(chatBridge), ({ engine, stage, request }) => Effect.andThen(stage.play({ _tag: "FileHeld", id: "file-1", host: "media-invented-1", content: "An invented drawing", outside: true }), engine.fetchFile(request)));
    const seen = await Promise.all([Effect.flatMap(withFile(cut), ({ engine, request }) => engine.fetchFile(request)), outside].map((asking) => Effect.runPromise(Effect.scoped(asking))));
    expect(seen).toEqual([{ refused: "PlatformUnavailable" }, { refused: "Forbidden" }]);
  });

  test("calls a file expired whose address the server of files no longer knows", async () => {
    const without = (status: number): Bridge => ({ ...chatBridge, connect: (host, checkpoints) => chatBridge.connect({ ...host, fetch: (address, options) => (isFileServer(address) ? Promise.resolve(new Response("", { status })) : host.fetch(address, options)) }, checkpoints) });
    const seen = await Promise.all([404, 410, 403].map((status) => Effect.runPromise(Effect.flatMap(withFile(without(status)), ({ engine, request }) => engine.fetchFile(request)).pipe(Effect.scoped))));
    expect(seen).toEqual([{ refused: "DownloadStopped", detail: "expired" }, { refused: "DownloadStopped", detail: "expired" }, { refused: "Forbidden" }]);
  });

  test("sends the whole file again to an engine that holds all of its bytes", async () => {
    const bytes = new TextEncoder().encode("An invented drawing");
    const seen = await Effect.runPromise(Effect.flatMap(withFile(chatBridge), ({ engine, request }) => engine.fetchFile(request, { bytes, version: "version-1" })).pipe(Effect.scoped));
    expect("arrival" in seen && { from: seen.arrival.from, text: new TextDecoder().decode(seen.arrival.file), stopped: seen.arrival.stopped }).toEqual({ from: 0, text: "An invented drawing", stopped: undefined });
  });

  test("leaves out a size that the service does not state, and the one of the message counts", async () => {
    const silent: Bridge = {
      ...chatBridge,
      connect: (host, checkpoints) =>
        chatBridge.connect(
          {
            ...host,
            fetch: async (address, options) => {
              const answer = await host.fetch(address, options);
              const headers = new Headers(answer.headers);
              headers.delete(sizeHeader);
              return new Response(answer.body, { status: answer.status, headers });
            },
          },
          checkpoints,
        ),
    };
    const asked = (size: number) => Effect.runPromise(Effect.flatMap(withFile(silent), ({ engine, request }) => engine.fetchFile({ ...request, attachment: { id: "file-1", size } })).pipe(Effect.scoped));
    const seen = (await Promise.all([asked(19), asked(20)])).map((answer) => "arrival" in answer && { size: answer.arrival.size, stopped: answer.arrival.stopped });
    expect(seen).toEqual([{ size: undefined, stopped: undefined }, { size: undefined, stopped: { refused: "DownloadStopped", detail: "interrupted" } }]);
  });

  test("lets go of a download that nobody reads once its scope ends", async () => {
    const signals: Array<AbortSignal> = [];
    const seen: Array<boolean> = [];
    const unread: Bridge = {
      ...chatBridge,
      connect: (host, checkpoints) =>
        Effect.map(
          chatBridge.connect(
            {
              ...host,
              fetch: (address, options) => {
                if (options?.signal instanceof AbortSignal && isFileServer(address)) signals.push(options.signal);
                return host.fetch(address, options);
              },
            },
            checkpoints,
          ),
          (connection) => ({ ...connection, ...(connection.download === undefined ? {} : { download: (request) => Effect.map(connection.download?.(request) ?? Effect.never, (answer) => (seen.push(...signals.map(({ aborted }) => aborted)), { ...answer, content: Stream.empty })) }) }),
        ),
    };
    await Effect.runPromise(Effect.flatMap(withFile(unread), ({ engine, request }) => Effect.map(engine.fetchFile(request), () => void seen.push(...signals.map(({ aborted }) => aborted)))).pipe(Effect.scoped));
    expect(seen).toEqual([false, true]);
  });
});
