import net from "node:net";

export const openStandIn = async ({ port, prefix, login }: { readonly port: number; readonly prefix: string; readonly login: string }) => {
  const server = net.createServer((client) => {
    const target = net.connect({ host: "127.0.0.1", port });
    let head: string | undefined = "";
    client.on("data", (chunk) => {
      if (head === undefined) return void target.write(chunk);
      head += chunk.toString("latin1");
      const end = head.indexOf("\r\n\r\n");
      if (end === -1) return;
      const [line = "", ...fields] = head.slice(0, end).split("\r\n");
      const kept = fields.filter((field) => !field.toLowerCase().startsWith("tailscale-"));
      const [method, path, protocol] = line.split(" ");
      target.write([`${method} /${prefix}${path} ${protocol}`, ...kept, `Tailscale-User-Login: ${login}`, "", head.slice(end + 4)].join("\r\n"), "latin1");
      head = undefined;
    });
    target.on("data", (chunk) => void client.write(chunk));
    for (const [own, other] of [[client, target], [target, client]] as const) {
      own.on("error", () => other.destroy());
      own.on("close", () => other.destroy());
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The stand-in listens on no port.");
  return { port: address.port, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
};
