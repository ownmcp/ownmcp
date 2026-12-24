import net from "node:net";

const [listen = "", delay = "", ...slow] = process.argv.slice(2);

net
  .createServer((client) => {
    const bus = net.connect("/run/dbus/system_bus_socket");
    let waits = false;
    let sent = Promise.resolve();
    client.on("data", (chunk) => {
      if (slow.some((request) => chunk.includes(request))) waits = true;
      bus.write(chunk);
    });
    bus.on("data", (chunk) => {
      const pause = waits ? Number(delay) : 0;
      waits = false;
      sent = sent.then(() => Bun.sleep(pause)).then(() => void client.write(chunk));
    });
    for (const socket of [client, bus]) {
      socket.on("error", () => undefined);
      socket.on("close", () => {
        client.destroy();
        bus.destroy();
      });
    }
  })
  .listen(listen, () => console.log("ready"));
