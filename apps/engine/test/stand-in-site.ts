import { createServer, type Socket } from "node:net";

export type StandIn = { readonly text?: string; readonly ends?: boolean };

export const standInAt = async (origin: string, { text, ends = false }: StandIn = {}) => {
  const asked = Promise.withResolvers<void>();
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("data", () => {
      asked.resolve();
      if (text !== undefined) socket.write(text, () => (ends ? socket.end() : undefined));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ port: Number(new URL(origin).port), host: "127.0.0.1" }, resolve);
  });
  return {
    asked: asked.promise,
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      }),
  };
};
