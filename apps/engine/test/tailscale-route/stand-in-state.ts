import { readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";

export type Command = "status" | "mappings" | "serve";

export type Call = { readonly command: Command; readonly args: ReadonlyArray<string>; readonly pid: number };

export type Session = { readonly id: string; readonly target: string; readonly port: number; readonly life: number };

export type Mode = {
  readonly hangs: ReadonlyArray<Command>;
  readonly fails: ReadonlyArray<Command>;
  readonly denies: boolean;
  readonly lingers: boolean;
  readonly logins: ReadonlyArray<string> | null;
};

type Sites = Readonly<Record<string, { readonly Handlers: Readonly<Record<string, { readonly Proxy: string }>> }>>;

type Listeners = { readonly TCP?: Readonly<Record<string, { readonly HTTPS?: boolean; readonly TCPForward?: string }>>; readonly Web?: Sites; readonly AllowFunnel?: Readonly<Record<string, boolean>> };

export type Mappings = Listeners & { readonly Foreground?: Readonly<Record<string, Listeners>> };

export type Status = { readonly Self: { readonly UserID: number; readonly DNSName: string }; readonly User: Readonly<Record<string, { readonly ID: number; readonly LoginName: string }>> | null };

const pausing = new Int32Array(new SharedArrayBuffer(4));

export const readIn = <A>(folder: string, name: "status" | "background" | "mode" | "session"): A => {
  const file = path.join(folder, `${name}.json`);
  for (let tries = 0; ; tries++)
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      if (tries === 20) throw error;
      Atomics.wait(pausing, 0, 0, 5);
    }
};

export const isLive = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    socket.on("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.on("error", () => resolve(false));
  });

const isHeld = ({ id, life }: Session) =>
  new Promise<boolean>((resolve) => {
    let heard = "";
    const socket = net.connect({ host: "127.0.0.1", port: life });
    socket.setTimeout(5_000, () => socket.destroy());
    socket.on("data", (bytes) => void (heard += bytes.toString()));
    socket.on("error", () => undefined);
    socket.on("close", () => resolve(heard === id));
  });

export const sessionIn = async (folder: string) => {
  const session = readIn<Session | null>(folder, "session");
  if (session === null) return undefined;
  return readIn<Mode>(folder, "mode").lingers || (await isHeld(session)) ? session : undefined;
};

export const mappingsIn = async (folder: string): Promise<Mappings> => {
  const [background, session] = [readIn<Mappings>(folder, "background"), await sessionIn(folder)];
  if (session === undefined) return background;
  const host = readIn<Status>(folder, "status").Self.DNSName.replace(/\.$/, "");
  const own: Listeners = { TCP: { "443": { HTTPS: true } }, Web: { [`${host}:443`]: { Handlers: { "/": { Proxy: session.target } } } } };
  return { ...background, Foreground: { ...background.Foreground, [session.id]: own } };
};
