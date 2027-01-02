import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { memoryCustodian } from "@ownmcp.dev/core/redact";
import { makeMarks, record } from "@ownmcp.dev/browser/authoring/recorder";
import { makeCaptures } from "@ownmcp.dev/mirror/capture";
import type { CaptureOwner } from "@ownmcp.dev/mirror/fence";
import { volumeGrowth } from "@ownmcp.dev/mirror/storage-authority";
import { Effect } from "effect";
import { exchange, makeFeed, site, tab, withCookies } from "../../../packages/browser/test/feed.ts";
import { servicesAt } from "../test/mirror-start.ts";
import { openFence } from "./daemon.ts";
import { mirrorLayout } from "./mirror-layout.ts";

const owner: CaptureOwner = { _tag: "Site", site: "shop.example", profile: "desk" };

const credential = "Ab+9/known value=1";

test("a recorded action is in the capture store with its requests in order and without a credential or typed text", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ownmcp-recorded-"));
  mkdirSync(path.dirname(mirrorLayout(root).fence), { recursive: true });
  try {
    const { entries, receipt } = await Effect.gen(function* () {
      const captures = yield* makeCaptures({ directory: mirrorLayout(root).captures, fence: yield* openFence(root, "fresh"), growth: yield* volumeGrowth([root]) });
      const recording = yield* captures.open(owner);
      const feed = yield* makeFeed();
      const recorder = yield* record({
        generation: feed.generation,
        target: tab.target,
        navigates: false,
        typed: ["hello there"],
        required: ["accounts"],
        custodians: Effect.succeed([memoryCustodian("accounts", [{ value: credential, identified: true }])]),
        marks: makeMarks(),
        sink: recording,
      });
      feed.answer("a", JSON.stringify({ echo: credential, asked: "hello", message: { text: "hidden", viewOnce: true } }));
      yield* feed.publish([
        ...exchange({ id: "a", url: `${site}/find?q=hello&token=${encodeURIComponent(credential)}`, body: "{}" }),
        withCookies("a", { sets: [`session=${credential}; Path=/`] }),
        ...exchange({ id: "b", method: "POST", headers: { "content-type": "application/json" }, sent: `[{"id":1},{"id":1}]`, until: "sent" }),
      ]);
      const seen = yield* recorder.end({ startedAt: 0, listeners: [] });
      yield* recording.end;
      return { entries: (yield* captures.read(owner, recording.id)) ?? [], receipt: seen };
    }).pipe(Effect.scoped, Effect.provide(servicesAt(root)), Effect.runPromise);
    expect(entries.map(({ kind }) => kind)).toEqual(["request", "cookie", "request", "observed"]);
    expect(entries[0]).toMatchObject({
      detail: { reference: 1, evidence: "unlinked", method: "GET", address: `${site}/find?q=[typed:1]&token=[redacted:known]`, status: 200 },
      received: { state: "complete", text: `{"echo":"[redacted:known]","asked":"[typed:1]","message":"[protected]"}` },
    });
    expect(entries[1]).toMatchObject({ detail: { by: "reply", change: "set", request: 1, name: "session" } });
    expect(entries[2]).toMatchObject({ detail: { reference: 2, evidence: "batch", positions: 2, status: null }, received: { state: "incomplete" } });
    expect(entries[3]).toMatchObject({ detail: { sockets: { sent: 0, received: 0 }, excluded: 0, closed: "ended" } });
    expect(receipt.candidates.map(({ reference }) => reference)).toEqual([1, 2]);
    for (const part of ["Ab+9", "Ab%2B9", Buffer.from(credential).toString("base64"), "hello", "hidden"]) expect(JSON.stringify([entries, receipt])).not.toContain(part);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
