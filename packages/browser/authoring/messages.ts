import { Option, Schema } from "effect";
import type { Event } from "../supervisor.ts";
import { type HeldBody, textOfBytes } from "./body.ts";

export interface Message {
  readonly socket: number;
  readonly document: string;
  readonly at: number;
  readonly isSent: boolean;
  readonly content: HeldBody;
  readonly size: number;
}

export interface Frame {
  readonly requestId: string;
  readonly timestamp: number | undefined;
  readonly text: string | undefined;
  readonly size: number;
  readonly state: "text" | "absent" | "unavailable" | "unsupported";
}

const Framed = Schema.decodeUnknownOption(
  Schema.Struct({ requestId: Schema.String, timestamp: Schema.optionalKey(Schema.Number), response: Schema.optionalKey(Schema.Struct({ opcode: Schema.Number, payloadData: Schema.String })) }),
);

const binary = /[\u0000-\u0008\u000b\u000e-\u001a\u001c-\u001f]/u;

const contentOf = (opcode: number, payload: string): Pick<Frame, "text" | "size" | "state"> => {
  if (opcode === 1) return { text: payload, size: Buffer.byteLength(payload), state: payload === "" ? "absent" : "text" };
  if (opcode !== 2) return { text: undefined, size: 0, state: "absent" };
  const bytes = Buffer.from(payload, "base64");
  const text = textOfBytes(bytes);
  if (bytes.length === 0) return { text: undefined, size: 0, state: "unavailable" };
  return text === undefined || binary.test(text) ? { text: undefined, size: bytes.length, state: "unsupported" } : { text, size: bytes.length, state: "text" };
};

export const frameIn = (event: Event): Frame | undefined =>
  Option.getOrUndefined(
    Option.map(Framed(event.params), ({ requestId, timestamp, response }) => ({
      requestId,
      timestamp,
      ...(response === undefined ? { text: undefined, size: 0, state: "unavailable" as const } : contentOf(response.opcode, response.payloadData)),
    })),
  );
