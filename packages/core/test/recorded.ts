import type { RecordedBody, ReplayCase } from "@ownmcp.dev/format/cases";
import { matches, sameUrl } from "@ownmcp.dev/format/request";
import { Effect } from "effect";
import { type Executor, type PageVisit, type PageVisited, ReplyLost, type SessionReply, type SessionRequest, UpstreamChanged } from "../executor.ts";

const bodyOf = (sent: string | undefined): RecordedBody | undefined => {
  if (sent === undefined) return undefined;
  try {
    return { kind: "json", value: JSON.parse(sent) };
  } catch {
    return { kind: "form", fields: [...new URLSearchParams(sent)].map(([name, value]) => ({ name, value })) };
  }
};

const unquote = (value: string) => (value.length >= 2 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value);

const methods = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

export const recorded = (replayCase: ReplayCase) => {
  let next = 0;
  const sent: SessionRequest[] = [];
  const strays: string[] = [];
  const answer = (request: SessionRequest) =>
    Effect.suspend((): Effect.Effect<SessionReply, ReplyLost | UpstreamChanged> => {
      sent.push(request);
      const cookies = Object.fromEntries(
        Object.entries(request.cookieHeaders ?? {}).map(([header, { cookie, transform }]) => {
          const value = replayCase.cookies?.[cookie] ?? "";
          return [header, transform === "unquote" ? unquote(value) : value];
        }),
      );
      const method = methods.find((known) => known === request.method);
      const exchange = replayCase.exchanges[next];
      next += 1;
      const concrete = method === undefined ? undefined : { method, url: request.url, headers: { ...request.headers, ...cookies }, body: bodyOf(request.body) };
      if (exchange === undefined || !("request" in exchange) || concrete === undefined || !matches(exchange.request, concrete)) {
        strays.push(JSON.stringify(concrete));
        return Effect.fail(new UpstreamChanged({ operation: request.operation }));
      }
      const { reply } = exchange;
      if (reply === undefined) return Effect.fail(new ReplyLost({ operation: request.operation }));
      const body = "text" in reply ? reply.text : "json" in reply ? JSON.stringify(reply.json) : "";
      return Effect.succeed<SessionReply>({ status: reply.status, headers: reply.headers ?? {}, body, ...(reply.redirect === undefined ? {} : { redirect: reply.redirect }) });
    });
  const prepare = (request: SessionRequest) => {
    const missing = Object.entries(request.cookieHeaders ?? {}).find(([, { cookie }]) => replayCase.cookies?.[cookie] === undefined);
    return missing === undefined ? Effect.void : Effect.fail(new UpstreamChanged({ operation: request.operation, derived: missing[0] }));
  };
  const visits: PageVisit[] = [];
  const visit = (asked: PageVisit) =>
    Effect.suspend((): Effect.Effect<PageVisited, UpstreamChanged> => {
      visits.push(asked);
      const exchange = replayCase.exchanges[next];
      next += 1;
      const number = asked.pager === undefined || asked.pager.number === 1 ? undefined : asked.pager.number;
      if (exchange === undefined || !("page" in exchange) || exchange.page.number !== number || !sameUrl(exchange.page.url, asked.url)) {
        strays.push(asked.url);
        return Effect.fail(new UpstreamChanged({ operation: asked.operation }));
      }
      if ("failed" in exchange) return Effect.succeed(exchange.failed === "NotFound" ? { kind: "reply", reply: { status: 404, headers: {}, body: "" } } : { kind: "changed" });
      return Effect.succeed("absent" in exchange ? { kind: "absent" } : { kind: "read", page: exchange.read });
    });
  const executor: Executor = { prepare, read: answer, write: answer, visits: (_call, walk) => walk(visit) };
  return { executor, visits: (): ReadonlyArray<PageVisit> => [...visits], sent: () => [...sent], strays: () => [...strays] };
};
