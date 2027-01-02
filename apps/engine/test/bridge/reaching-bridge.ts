import { appendFileSync } from "node:fs";
import { type Bridge, type Network, NotConnected, RequestRefused, SiteAnswer } from "@ownmcp.dev/bridge-sdk";
import { Effect, Stream } from "effect";
import { chatBridge } from "../../../../fixtures/chat/bridge.ts";

const endOf = (error: unknown) => (error instanceof RequestRefused ? "refused" : error instanceof NotConnected ? `not connected, ${error.code}` : error instanceof Error && "code" in error ? String(error.code) : String(error));

const opens = async (network: Network, address: string) => {
  const socket = await network.webSocket(address);
  return new Promise<string>((resolve) => {
    socket.addEventListener("open", () => (socket.close(), resolve("opened")));
    socket.addEventListener("error", () => resolve("failed"));
  });
};

export const reachingBridge = (mark: string, address: string): Bridge => {
  const socketAddress = address.replace(/^http/u, "ws");
  const tries = (kind: string, network: Network, to = address) =>
    Effect.promise(async () => {
      const request = await network.fetch(to).then(({ status }) => String(status), endOf);
      const socket = await opens(network, socketAddress).catch(endOf);
      appendFileSync(mark, `${kind}: ${request}, ${socket}\n`);
    });
  return {
    ...chatBridge,
    capabilities: { ...chatBridge.capabilities, requests: ["site", address, socketAddress].map((destination) => ({ purpose: "test", method: "GET", destination }) as Bridge["capabilities"]["requests"][number]) },
    connect: (host) => Effect.as(tries("connect", host), { events: Stream.never }),
    signIn: (host) => Effect.as(tries("sign in", host), { authority: "space-1", subject: "person-1" }),
    checkSite: (site, network) => Effect.as(tries("check", network, site), SiteAnswer.cases.OtherSoftware.make({})),
  };
};
