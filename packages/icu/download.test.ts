import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { download } from "./download.ts";

const file = "the pinned file";
const page = "<html>try again later</html>";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const answering = (...answers: ReadonlyArray<() => Response>) => {
  let requests = 0;
  const server = Bun.serve({
    port: 0,
    fetch: () => {
      const answer = answers[Math.min(requests, answers.length - 1)];
      requests += 1;
      return answer?.() ?? new Response(null, { status: 500 });
    },
  });
  return { url: new URL("/file", server.url).href, requests: () => requests, [Symbol.asyncDispose]: () => server.stop(true) };
};

describe("the download of a pinned file", () => {
  test("returns the file after an error page and after a page with status 200", async () => {
    await using server = answering(
      () => new Response(page, { status: 503 }),
      () => new Response(page),
      () => new Response(file),
    );
    expect(new TextDecoder().decode(await download(server.url, sha256(file), [0, 0, 0]))).toBe(file);
    expect(server.requests()).toBe(3);
  });

  test("never returns other bytes, and names the status of the last answer and both digests", async () => {
    await using server = answering(() => new Response(page, { status: 503 }));
    await expect(download(server.url, sha256(file), [0, 0])).rejects.toThrow(`${server.url} answered 503 with ${page.length} bytes and SHA-256 ${sha256(page)}, and the pin is ${sha256(file)}`);
    expect(server.requests()).toBe(3);
  });
});
