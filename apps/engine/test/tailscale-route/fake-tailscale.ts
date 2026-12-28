import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { openStandIn } from "../../src/probe-stand-in.ts";
import { type Command, type Mappings, mappingsIn, type Mode, readIn, sessionIn, type Session, type Status } from "./stand-in-state.ts";

const [folder = "", ...args] = process.argv.slice(2);
const command: Command = args[0] === "status" ? "status" : args[1] === "status" ? "mappings" : "serve";
const mode = () => readIn<Mode>(folder, "mode");

const refuse = (words: string) => {
  console.error(words);
  process.exit(1);
};

process.on("SIGTERM", () => undefined);
setInterval(() => existsSync(folder) || process.exit(1), 500);
appendFileSync(path.join(folder, "calls"), `${JSON.stringify({ command, args, pid: process.pid })}\n`);
while (mode().hangs.includes(command)) await Bun.sleep(20);
if (mode().fails.includes(command)) refuse("secret-words: failed to connect to local tailscaled");

if (command !== "serve") {
  await Bun.write(Bun.stdout, JSON.stringify(command === "status" ? readIn<Status>(folder, "status") : await mappingsIn(folder), undefined, 2));
  process.exit(0);
}

if (args[1] === "reset") {
  for (const [name, value] of [["background", {}], ["session", null]] as const) writeFileSync(path.join(folder, `${name}.json`), JSON.stringify(value));
  process.exit(0);
}

const [, , target = ""] = args;
if (mode().denies) refuse("sending serve config: Access denied: serve config denied\n\nUse 'sudo tailscale serve --https=443'.\nTo not require root, use 'sudo tailscale set --operator=$USER' once.");
const listens = ({ TCP, Foreground }: Mappings) => [TCP, ...Object.values(Foreground ?? {}).map((session) => session.TCP)].some((ports) => ports?.["443"] !== undefined);
if (listens(readIn<Mappings>(folder, "background")) || (await sessionIn(folder)) !== undefined) refuse("sending serve config: updating config: listener already exists for port 443");
const { port, pathname } = new URL(target);
const loginOf = ({ Self, User }: Status) => User?.[String(Self.UserID)]?.LoginName;
const standIn = await openStandIn({ port: Number(port), prefix: pathname.slice(1), login: () => mode().logins ?? [loginOf(readIn<Status>(folder, "status")) ?? ""] });
const id = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
const life = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => undefined, open: (socket) => void socket.end(id) } });
const session: Session = { id, target, port: standIn.port, life: life.port };
writeFileSync(path.join(folder, "session.json"), JSON.stringify(session));
