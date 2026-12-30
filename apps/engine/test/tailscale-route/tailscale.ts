import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { nextStepsOn, type RouteState } from "@ownmcp.dev/contracts/tailscale";
import { system } from "../../src/system.ts";
import { listenersOf, scratch } from "../harness.ts";
import { host } from "./harness.ts";
import { type Call, type Command, isLive, type Mappings, mappingsIn, type Mode, type Session, sessionIn } from "./stand-in-state.ts";
import { owner } from "./sign-in.ts";

export const nextOf = (state: RouteState) => nextStepsOn(system)[state] ?? undefined;

export type StatusChange = {
  readonly BackendState?: string;
  readonly host?: string;
  readonly Self?: object;
  readonly CurrentTailnet?: object | null;
  readonly CertDomains?: ReadonlyArray<string> | null;
  readonly User?: object | null;
};

export const statusWith = ({ BackendState = "Running", host: named = host, Self, CurrentTailnet, ...rest }: StatusChange = {}) => ({
  Version: "1.106.6-tfixture-gfixture",
  TUN: true,
  BackendState,
  HaveNodeKey: true,
  AuthURL: "",
  TailscaleIPs: ["100.64.0.10"],
  Self: {
    ID: owner.node,
    NodeID: 2001,
    PublicKey: `nodekey:${"0".repeat(64)}`,
    HostName: named.split(".")[0],
    DNSName: `${named}.`,
    OS: "linux",
    UserID: 1001,
    TailscaleIPs: ["100.64.0.10"],
    AllowedIPs: ["100.64.0.10/32"],
    Addrs: null,
    Online: true,
    CapMap: { https: null },
    KeyExpiry: "2027-06-01T00:00:00Z",
    ...Self,
  },
  Health: null,
  MagicDNSSuffix: named.split(".").slice(1).join("."),
  CurrentTailnet: CurrentTailnet === null ? null : { Name: owner.login, StableID: owner.device, MagicDNSSuffix: named.split(".").slice(1).join("."), MagicDNSEnabled: true, ...CurrentTailnet },
  CertDomains: [named],
  ExtraRecords: null,
  Peer: null,
  User: { "1001": { ID: 1001, LoginName: owner.login, DisplayName: "Owner" } },
  ClientVersion: null,
  ...rest,
});

export const emptyStatus = (BackendState: string) => ({ ...statusWith({ BackendState, CurrentTailnet: null, CertDomains: null, User: null }), Self: { ID: "", NodeID: 0, HostName: "secret-host", DNSName: "", OS: "linux", UserID: 0, TailscaleIPs: null, Online: false } });

export const forwarding = (target: string, named = host): Mappings => ({ TCP: { "443": { HTTPS: true } }, Web: { [`${named}:443`]: { Handlers: { "/": { Proxy: target } } } } });

export type StandInTailscale = ReturnType<typeof standInTailscale>;

export const standInTailscale = () => {
  const folder = scratch("tailscale");
  const write = (name: "status" | "background" | "mode" | "session", value: unknown) => writeFileSync(path.join(folder, `${name}.json`), JSON.stringify(value));
  let mode: Mode = { hangs: [], fails: [], denies: false, lingers: false, logins: null };
  const set = (fields: Partial<Mode>) => write("mode", (mode = { ...mode, ...fields }));
  const file = path.join(folder, "calls");
  const calls = (command?: Command): ReadonlyArray<Call> =>
    existsSync(file)
      ? readFileSync(file, "utf8")
          .split("\n")
          .filter((line) => line !== "")
          .map((line): Call => JSON.parse(line))
          .filter((call) => command === undefined || call.command === command)
      : [];
  set({});
  write("status", statusWith());
  write("background", {});
  write("session", null);
  return {
    folder,
    set,
    calls,
    status: (document: unknown) => write("status", document),
    background: (document: Mappings) => write("background", document),
    left: (session: Session) => write("session", session),
    session: () => sessionIn(folder),
    mappings: () => mappingsIn(folder),
  };
};

export const lastOf = async <A>(read: () => Promise<A>, isLast: (value: A) => boolean, ms = 10_000) => {
  for (const from = performance.now(); ; await Bun.sleep(20)) {
    const value = await read();
    if (isLast(value) || performance.now() - from > ms) return value;
  }
};

export const statusOn = (port: number, address = "/mcp") => fetch(`http://127.0.0.1:${port}${address}`, { keepalive: false, headers: { host } }).then(({ status }) => status, () => "refused");

export const listenersLeft = (own?: number) =>
  lastOf(
    async () => (await listenersOf(process.pid)).filter((line) => own === undefined || line.includes(`:${own}`)),
    (lines) => lines.length === 0,
  );

export const mappingsLeft = ({ mappings }: Pick<StandInTailscale, "mappings">) => lastOf(mappings, ({ Foreground }) => Foreground === undefined);

export const freed = async (port: number) => {
  for (const from = performance.now(); await isLive(port); await Bun.sleep(10)) if (performance.now() - from > 30_000) throw new Error(`The port ${port} stayed taken.`);
};

export const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
