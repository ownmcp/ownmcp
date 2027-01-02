import { appendFileSync, existsSync } from "node:fs";
import { type Bridge, type Network, NotConnected, RequestRefused, SiteAnswer } from "@ownmcp.dev/bridge-sdk";
import { Effect, Schema, Stream } from "effect";
import { ChatError } from "effect/chat";
import { chatBridge } from "../../../../fixtures/chat/bridge.ts";

const isRefused = Schema.is(RequestRefused);

const isNotConnected = Schema.is(NotConnected);

const endOf = (error: unknown) => (isRefused(error) ? "refused" : isNotConnected(error) ? `not connected, ${error.code}` : error instanceof Error && "code" in error ? String(error.code) : String(error));

const opens = async (network: Network, address: string) => {
  const socket = await network.webSocket(address);
  return new Promise<string>((resolve) => {
    socket.addEventListener("open", () => (socket.close(), resolve("opened")));
    socket.addEventListener("error", () => resolve("failed"));
  });
};

type Library = { readonly send: typeof fetch; readonly Socket: typeof WebSocket; readonly Source: new (address: string) => unknown };

const constructed = (make: () => unknown) => {
  try {
    make();
    return "made";
  } catch (error) {
    return endOf(error);
  }
};

export const reachingBridge = (mark: string, address: string, library?: Library): Bridge => {
  const socketAddress = address.replace(/^http/u, "ws");
  const tries = (kind: string, network: Network, to = address) =>
    Effect.promise(async () => {
      if (library !== undefined) {
        const { send, Socket, Source } = library;
        const undeclared = address.replace("localhost", "127.0.0.1");
        const ends = [await send(to).then(({ status }) => String(status), endOf), await send(undeclared).then(({ status }) => String(status), endOf), constructed(() => new Socket(socketAddress)), constructed(() => new Source(address))];
        appendFileSync(mark, `library: ${ends.join(", ")}\n`);
      }
      const request = await network.fetch(to).then(({ status }) => String(status), endOf);
      const socket = await opens(network, socketAddress).catch(endOf);
      appendFileSync(mark, `${kind}: ${request}, ${socket}\n`);
    }).pipe(Effect.andThen(Effect.suspend(() => (existsSync(`${mark}-fails`) ? Effect.fail(new ChatError.ChatError({ platform: "reaching", op: kind, reason: new ChatError.Transport({ retry: "retry" }) })) : Effect.void))));
  return {
    ...chatBridge,
    capabilities: { ...chatBridge.capabilities, site: "given", requests: ["site", address, socketAddress].map((destination) => ({ purpose: "test", method: "GET", destination }) as Bridge["capabilities"]["requests"][number]) },
    state: {
      migrate: (_, held) => {
        void fetch(address).then(({ status }) => String(status), endOf).then((end) => appendFileSync(mark, `step: ${end}\n`));
        return held;
      },
      opens: () => true,
    },
    connect: (host) => Effect.as(tries("connect", host), { events: Stream.never, operations: { reach: { effect: "read", run: () => Effect.as(tries("call", host), null) } } }),
    signIn: (host) => Effect.as(tries("sign in", host), { authority: "space-1", subject: "person-1" }),
    checkSite: (site, network) => Effect.as(tries("check", network, site), SiteAnswer.cases.OtherSoftware.make({})),
  };
};
