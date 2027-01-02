import dns from "node:dns/promises";
import net from "node:net";
import { RequestRefused } from "@ownmcp.dev/bridge-sdk";
import type { SiteAddress } from "@ownmcp.dev/bridge-sdk/capabilities";
import { limits } from "./limits.ts";
import { type Place, placeOf } from "./peers.ts";

export type Site = { readonly address: SiteAddress; readonly isNear: boolean };

export type Peer = { readonly href: string; readonly serverName?: string };

export type Reach = (address: URL, signal: AbortSignal | null) => Promise<Peer>;

export type Lookup = (name: string) => Promise<readonly string[]>;

export type Connect = (place: { readonly host: string; readonly port: number }) => net.Socket;

type ReachOptions = { readonly site?: Site | undefined; readonly lookup?: Lookup; readonly connect?: Connect; readonly onLocal?: () => void; readonly waitMillis?: number };

const ports: Readonly<Record<string, number>> = { "https:": 443, "wss:": 443, "http:": 80, "ws:": 80 };

const portOf = ({ port, protocol }: URL) => (port === "" ? (ports[protocol] ?? 0) : Number(port));

const systemLookup: Lookup = async (name) => (await dns.lookup(name, { all: true })).map(({ address }) => address);

export const within = async <A>(work: Promise<A>, signal: AbortSignal | null): Promise<A> => {
  if (signal === null) return work;
  const ended = Promise.withResolvers<never>();
  const end = () => ended.reject(signal.reason);
  if (signal.aborted) end();
  signal.addEventListener("abort", end, { once: true });
  try {
    return await Promise.race([work, ended.promise]);
  } finally {
    signal.removeEventListener("abort", end);
  }
};

const isPlain = ({ protocol }: URL) => protocol === "http:" || protocol === "ws:";

const placeKey = (address: URL) => `${isPlain(address) ? "plain" : "secure"} ${address.hostname} ${portOf(address)}`;

const takenAt = (address: URL, site: Site | undefined): ReadonlySet<Place> => {
  const isNear = site?.isNear === true && placeKey(new URL(site.address)) === placeKey(address);
  return new Set<Place>([...(isPlain(address) ? [] : (["public"] as const)), ...(isNear ? (["near"] as const) : [])]);
};

const firstToOpen = async (hosts: readonly string[], port: number, connect: Connect, signal: AbortSignal) => {
  const sockets: net.Socket[] = [];
  let isOver = false;
  let turn: Promise<unknown> = Promise.resolve();
  const tries = hosts.map((host) => {
    const own = turn.then(() => {
      if (isOver) throw new Error("over");
      return new Promise<string>((resolve, reject) => {
        const socket = connect({ host, port });
        sockets.push(socket);
        socket.once("connect", () => resolve(host)).on("error", reject);
      });
    });
    const failed = new Promise<unknown>((resolve) => void own.catch(resolve));
    turn = turn.then(() => Promise.race([failed, Bun.sleep(limits.nextAddressMillis)]));
    return own;
  });
  try {
    return await within(Promise.any(tries), signal);
  } catch (error) {
    throw error instanceof AggregateError ? Object.assign(new Error("No address of the name opened a connection."), { code: error.errors[0].code }) : error;
  } finally {
    isOver = true;
    for (const socket of sockets) socket.destroy();
  }
};

const sharedOver = (lookup: Lookup) => {
  const underWay = new Map<string, Promise<readonly string[]>>();
  return (name: string, limit: AbortSignal) => {
    const running = underWay.get(name);
    if (running !== undefined) return running;
    const asked = lookup(name);
    const forget = () => {
      limit.removeEventListener("abort", forget);
      if (underWay.get(name) === asked) underWay.delete(name);
    };
    limit.addEventListener("abort", forget);
    underWay.set(name, asked);
    asked.then(forget, forget);
    return asked;
  };
};

export const reachOf = ({ site, lookup = systemLookup, connect = net.connect, onLocal = () => undefined, waitMillis = limits.lookupMillis }: ReachOptions = {}): Reach => {
  const addressesOf = sharedOver(lookup);
  const winners = new Map<string, string>();

  const chosenFrom = async (usable: readonly string[], address: URL, signal: AbortSignal) => {
    const [only, ...others] = usable;
    if (only === undefined) throw new RequestRefused({ origin: address.origin });
    if (others.length === 0) return only;
    const port = portOf(address);
    const key = `${address.hostname} ${port}`;
    const last = winners.get(key);
    const winner = await firstToOpen(last === undefined || !usable.includes(last) ? usable : [last, ...usable.filter((host) => host !== last)], port, connect, signal);
    winners.set(key, winner);
    return winner;
  };

  return async (address, given) => {
    const limit = AbortSignal.timeout(waitMillis);
    const signal = given === null ? limit : AbortSignal.any([limit, given]);
    const taken = takenAt(address, site);
    const name = address.hostname.replace(/^\[|\]$/gu, "");
    const isNumber = net.isIP(name) !== 0;
    if (taken.size === 0) throw new RequestRefused({ origin: address.origin });
    const found = isNumber ? [name] : await within(addressesOf(name, limit), signal);
    const usable = found.filter((each) => taken.has(placeOf(each)));
    if (usable.length === 0 && found.every((each) => placeOf(each) !== "public")) onLocal();
    const host = await chosenFrom(usable, address, signal);
    if (isNumber) return { href: address.href };
    const peer = new URL(address);
    peer.hostname = net.isIPv6(host) ? `[${host}]` : host;
    return { href: peer.href, serverName: name };
  };
};
