import net from "node:net";

const bodyLengthOf = (fields: ReadonlyArray<string>) => {
  const valueOf = (name: string) => fields.find((field) => field.toLowerCase().startsWith(`${name}:`))?.slice(name.length + 1).trim();
  return valueOf("transfer-encoding") === undefined ? Number(valueOf("content-length") ?? 0) : Number.POSITIVE_INFINITY;
};

const rewriting = (rewritten: (line: string, fields: ReadonlyArray<string>) => ReadonlyArray<string>) => {
  let head = "";
  let body = 0;
  return (received: string) => {
    let rest = received;
    let sent = "";
    while (rest !== "") {
      const part = rest.slice(0, body);
      body -= part.length;
      sent += part;
      head += rest.slice(part.length);
      const end = head.indexOf("\r\n\r\n");
      if (end === -1) break;
      const [line = "", ...fields] = head.slice(0, end).split("\r\n");
      rest = head.slice(end + 4);
      head = "";
      body = bodyLengthOf(fields);
      sent += [...rewritten(line, fields), "", ""].join("\r\n");
    }
    return sent;
  };
};

export type StandIn = {
  readonly port: number;
  readonly prefix: string;
  readonly login: string | (() => ReadonlyArray<string>);
  readonly at?: number;
};

export const openStandIn = async ({ port, prefix, login, at = 0 }: StandIn) => {
  const open = new Set<net.Socket>();
  const server = net.createServer((client) => {
    const target = net.connect({ host: "127.0.0.1", port });
    const forwarded = rewriting((line, fields) => {
      const kept = fields.filter((field) => !field.toLowerCase().startsWith("tailscale-"));
      const [method, path, protocol] = line.split(" ");
      return [`${method} /${prefix}${path} ${protocol}`, ...kept, ...(typeof login === "string" ? [login] : login()).map((sent) => `Tailscale-User-Login: ${sent}`)];
    });
    client.on("data", (chunk) => void target.write(forwarded(chunk.toString("latin1")), "latin1"));
    target.on("data", (chunk) => void client.write(chunk));
    for (const [own, other] of [[client, target], [target, client]] as const) {
      open.add(own);
      own.on("error", () => other.destroy());
      own.on("close", () => {
        open.delete(own);
        other.destroy();
      });
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(at, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The stand-in listens on no port.");
  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
      for (const socket of open) socket.destroy();
    });
  return { port: address.port, close };
};
