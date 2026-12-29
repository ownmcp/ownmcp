import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { Effect, Option, Schema } from "effect";
import { encoded, type Feed, type FeedEvent, type Line, replay } from "./feed.ts";
import { openWebSocket } from "./socket.ts";
import { type AccountId, accounts } from "./state.ts";

export const botTokens: Readonly<Record<AccountId, string>> = { a: "invented-bot-a", b: "invented-bot-b", c: "invented-bot-c" };

export const gatewayVersion = 10;
export const gatewayEvent = "FEED_EVENT";

const op = { dispatch: 0, heartbeat: 1, identify: 2, resume: 6, reconnect: 7, invalidSession: 9, hello: 10, acknowledgement: 11 } as const;
const otherOps: ReadonlySet<number> = new Set([3, 4, 8, 31, 43]);
const closeCodes = { unknownOpcode: 4001, decodeError: 4002, notAuthenticated: 4003, authenticationFailed: 4004, alreadyAuthenticated: 4005, invalidSequence: 4007 } as const;
const endingCodes: ReadonlySet<number | undefined> = new Set([1000, 1001]);

const Frame = Schema.fromJsonString(Schema.Struct({ op: Schema.Int, d: Schema.optionalKey(Schema.Unknown) }));
const decodeFrame = Schema.decodeUnknownOption(Frame);
const decodeHeartbeat = Schema.decodeUnknownOption(Schema.NullOr(Schema.Int));
const decodeIdentify = Schema.decodeUnknownOption(Schema.Struct({ token: Schema.String, intents: Schema.Int, properties: Schema.Record(Schema.String, Schema.Unknown) }));
const decodeResume = Schema.decodeUnknownOption(Schema.Struct({ token: Schema.String, session_id: Schema.String, seq: Schema.Int }));

const accountOf = (token: string) => (Object.keys(accounts) as AccountId[]).find((account) => botTokens[account] === token);

const payload = (code: number, d: unknown, s: number | null = null, t: string | null = null) => encoded({ op: code, d, s, t });

type Session = { readonly id: string; readonly account: AccountId; readonly events: Array<{ readonly number: number; readonly event: FeedEvent }>; readonly unlisten: () => void; sequence: number; line: Line | undefined };

export const makeGateway = (feed: Feed) => {
  const sessions = new Map<string, Session>();
  const withheld = new Map<AccountId, number>();
  const addresses = new Map<AccountId, string>();
  let made = 0;
  let interval = 45_000;

  const sessionsOf = (account: AccountId) => [...sessions.values()].filter((session) => session.account === account);

  const dispatch = (session: Session, event: string, d: unknown) => {
    session.sequence += 1;
    session.line?.send(payload(op.dispatch, d, session.sequence, event));
  };

  const offer = (line: Line | undefined, sequence: number, event: FeedEvent) => line?.offer(event.number, payload(op.dispatch, event, sequence, gatewayEvent));

  const forget = (session: Session) => {
    session.unlisten();
    sessions.delete(session.id);
  };

  const begin = (account: AccountId, line: Line) => {
    made += 1;
    const session: Session = {
      id: `session-${made}`,
      account,
      events: [],
      sequence: 0,
      line,
      unlisten: feed.listen(account, (event) => {
        session.sequence += 1;
        session.events.push({ number: session.sequence, event });
        offer(session.line, session.sequence, event);
      }),
    };
    sessions.set(session.id, session);
    return session;
  };

  const acknowledges = (account: AccountId | undefined) => {
    const left = account === undefined ? 0 : (withheld.get(account) ?? 0);
    if (account !== undefined && left > 0) withheld.set(account, left - 1);
    return left === 0;
  };

  const open = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const { line, close, listen } = openWebSocket(feed, "gateway", payload(op.heartbeat, null), request, socket, head);
    let account: AccountId | undefined;
    const attached = () => [...sessions.values()].find((session) => session.line === line);

    const identify = (d: unknown) => {
      if (attached() !== undefined) return close(closeCodes.alreadyAuthenticated);
      const identity = Option.getOrUndefined(decodeIdentify(d));
      if (identity === undefined) return close(closeCodes.unknownOpcode);
      const known = accountOf(identity.token);
      if (known === undefined) return close(closeCodes.authenticationFailed);
      account = known;
      line.bind(known, undefined);
      const session = begin(known, line);
      dispatch(session, "READY", {
        v: gatewayVersion,
        user: { id: `bot-${known}`, username: accounts[known], bot: true },
        guilds: [],
        session_id: session.id,
        resume_gateway_url: addresses.get(known) ?? `ws://${request.headers.host ?? ""}/gateway`,
        application: { id: `application-${known}`, flags: 0 },
      });
    };

    const resume = (d: unknown) => {
      if (attached() !== undefined) return close(closeCodes.alreadyAuthenticated);
      const asked = Option.getOrUndefined(decodeResume(d));
      if (asked === undefined) return close(closeCodes.unknownOpcode);
      const known = accountOf(asked.token);
      if (known === undefined) return close(closeCodes.authenticationFailed);
      account = known;
      line.bind(known, asked.seq);
      const session = sessions.get(asked.session_id);
      if (session === undefined || session.account !== known) return line.send(payload(op.invalidSession, false));
      if (asked.seq < 0 || asked.seq > session.sequence) return close(closeCodes.invalidSequence);
      const { latest, gap } = feed.replayOf(known);
      const { missed, complete } = replay(session.events, asked.seq, latest);
      if (!complete && gap === "answered") {
        forget(session);
        return line.send(payload(op.invalidSession, false));
      }
      session.line?.cut();
      session.line = line;
      for (const { number, event } of missed) offer(line, number, event);
      dispatch(session, "RESUMED", {});
    };

    line.onEnd((closeCode) => {
      const session = attached();
      if (session === undefined) return;
      session.line = undefined;
      if (endingCodes.has(closeCode)) forget(session);
    });
    line.send(payload(op.hello, { heartbeat_interval: interval }));
    listen((text) => {
      const frame = Option.getOrUndefined(decodeFrame(text));
      if (frame === undefined) return close(closeCodes.decodeError);
      if (frame.op === op.heartbeat) {
        if (Option.isNone(decodeHeartbeat(frame.d))) return close(closeCodes.unknownOpcode);
        return acknowledges(account) ? line.send(payload(op.acknowledgement, null)) : undefined;
      }
      if (frame.op === op.identify) return identify(frame.d);
      if (frame.op === op.resume) return resume(frame.d);
      if (!otherOps.has(frame.op)) return close(closeCodes.unknownOpcode);
      if (attached() === undefined) close(closeCodes.notAuthenticated);
    });
  };

  return {
    open,
    directions: {
      announceInterval: (millis: number) =>
        Effect.sync(() => {
          interval = millis;
        }),
      withholdAcknowledgements: (account: AccountId, heartbeats: number) => Effect.sync(() => void withheld.set(account, heartbeats)),
      nameResumeAddress: (account: AccountId, address: string) => Effect.sync(() => void addresses.set(account, address)),
      askToReconnect: (account: AccountId) =>
        Effect.sync(() => {
          for (const { line } of sessionsOf(account)) line?.send(payload(op.reconnect, null));
        }),
      endSession: (account: AccountId, resumable: boolean) =>
        Effect.sync(() => {
          for (const session of sessionsOf(account)) {
            session.line?.send(payload(op.invalidSession, resumable));
            session.line = undefined;
            if (!resumable) forget(session);
          }
        }),
    },
  };
};

export type Gateway = ReturnType<typeof makeGateway>;
