import { ownBody } from "../../src/tailscale-route/owned-body.ts";

const length = 14_000;

const filled = 0xaa;

const answer = () => new Uint8Array(length).fill(filled);

const until = async (holds: () => boolean) => {
  for (const from = Date.now(); !holds(); await Bun.sleep(5)) if (Date.now() - from > 10_000) throw new Error("The state was not reached.");
};

const reader = 'exec 3<>"/dev/tcp/127.0.0.1/$1" && printf "GET / HTTP/1.1\\r\\nhost: a\\r\\n\\r\\n" >&3 && read -r go; cat <&3';

const unread = async (body: () => ReadableStream<Uint8Array>) => {
  let asked = false;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    development: false,
    fetch: () => {
      asked = true;
      return new Response(body());
    },
  });
  const client = Bun.spawn(["bash", "-c", reader, "bash", String(server.port)], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  await until(() => asked);
  const isWhole = async () => {
    client.stdin.write("go\n");
    client.stdin.end();
    const bytes = new Uint8Array(await new Response(client.stdout).arrayBuffer());
    return bytes.filter((byte) => byte === filled).length === length;
  };
  return { leave: () => client.kill(), isWhole };
};

const owned = async () => {
  let overs = 0;
  const made = ownBody(answer(), { admits: () => true, isHeld: () => true, over: () => void (overs += 1) });
  return { cut: made.cut, ...(await unread(() => made.body)), overs: () => overs };
};

const bare = async () => {
  let isConfirmed = false;
  let cut = () => {};
  const pull = async (controller: ReadableStreamDirectController) => {
    cut = () => void controller.close(new Error("The answer ended."));
    await controller.write(answer());
    isConfirmed = true;
    await new Promise(() => undefined);
  };
  const client = await unread(() => new ReadableStream<Uint8Array>({ type: "direct", pull }));
  await until(() => isConfirmed);
  await Bun.sleep(100);
  cut();
  return client.isWhole();
};

const [ended, left] = [await owned(), await owned()];
const isBareWhole = await bare();
const waiting = [ended.overs(), left.overs()];
ended.cut();
left.leave();
await until(() => left.overs() > 0);
process.stdout.write(JSON.stringify({ isBareWhole, waiting, isCutWhole: await ended.isWhole(), after: [ended.overs(), left.overs()] }), () => process.exit(0));
