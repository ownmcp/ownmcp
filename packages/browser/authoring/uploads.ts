import { type HeldBody, kindOf, textOfBytes } from "./body.ts";
import { type Headers, typeOf } from "./headers.ts";

interface Upload {
  readonly filename?: string;
  readonly type?: string;
  readonly size: number | null;
  readonly together?: number;
}

type Field = Readonly<Record<string, string | Upload>>;

const asRead = (body: string): Uint8Array => Buffer.from(body, "latin1");

const unescaped = (name: string) => name.replace(/%(22|0D|0A)/giu, (_, code: string) => String.fromCharCode(Number.parseInt(code, 16)));

const isMultipart = (type: string) => /^\s*multipart\/form-data\s*(?:;|$)/iu.test(type);

const fieldIn = (written: string, emptySize: 0 | null): Field | undefined => {
  const at = written.indexOf("\r\n\r\n");
  const head = at < 2 ? undefined : textOfBytes(asRead(written.slice(2, at)));
  const placed = head?.match(/^content-disposition:.*$/gimu) ?? [];
  const [, name, filename] = /^content-disposition:[ \t]*form-data;[ \t]*name="([^"\\]*)"(?:;[ \t]*filename="([^"\\]*)")?[ \t]*$/iu.exec(placed[0] ?? "") ?? [];
  if (head === undefined || name === undefined || placed.length !== 1) return undefined;
  const type = /^content-type:[ \t]*([^\r\n]+)/imu.exec(head)?.[1]?.trim();
  const content = written.slice(at + 4);
  const text = filename === undefined && kindOf(type) !== undefined ? textOfBytes(asRead(content)) : undefined;
  return { [unescaped(name)]: text ?? { ...(filename === undefined ? {} : { filename: unescaped(filename) }), ...(type === undefined ? {} : { type }), size: content === "" ? emptySize : content.length } };
};

const formIn = (bytes: Uint8Array, type: string | undefined, emptySize: 0 | null): string | undefined => {
  if (type === undefined || !isMultipart(type)) return undefined;
  const [, quoted, bare] = /;\s*boundary=(?:"([^"]{1,200})"|([^\s;"]{1,200}))/iu.exec(type) ?? [];
  const boundary = quoted ?? bare;
  if (boundary === undefined) return undefined;
  const [before, ...written] = `\r\n${Buffer.from(bytes).toString("latin1")}`.split(`\r\n--${boundary}`);
  const end = written.pop();
  if (before !== "" || end?.startsWith("--") !== true) return undefined;
  const fields = written.map((part) => fieldIn(part, emptySize));
  return fields.includes(undefined) ? undefined : JSON.stringify(fields);
};

const fieldsOf = (form: string): ReadonlyArray<Field> => JSON.parse(form) as ReadonlyArray<Field>;

const isOpen = (value: string | Upload): value is Upload => typeof value !== "string" && value.size === null;

const sized = (form: string, left: number): string => {
  const fields = fieldsOf(form);
  const open = fields.flatMap(Object.values<string | Upload>).filter(isOpen).length;
  if (open === 0) return form;
  const size = left === 0 || open === 1 ? { size: left } : { size: null, together: left };
  return JSON.stringify(fields.map((field) => Object.fromEntries(Object.entries(field).map(([name, value]) => [name, isOpen(value) ? { ...value, ...size } : value]))));
};

const uploaded = "file";

export const writtenFields = (form: string): string => {
  const written = new URLSearchParams();
  for (const [name, value] of fieldsOf(form).flatMap((field) => Object.entries(field))) written.append(name, typeof value === "string" ? value : value.size === 0 ? "" : uploaded);
  return written.toString();
};

export interface Posting {
  readonly headers: Headers;
  sent: HeldBody;
  isForm?: true;
  sentSize?: number;
  wire?: number;
}

export const sentType = ({ headers, isForm }: Pick<Posting, "headers" | "isForm">): string | undefined => (isForm === true ? "application/json" : typeOf(headers));

export const readsPosted = (hop: Posting, bytes: Uint8Array, held: (text: string) => HeldBody): void => {
  const type = typeOf(hop.headers);
  const form = formIn(bytes, type, null);
  hop.sentSize = bytes.length;
  if (bytes.length === 0) return;
  if (form !== undefined) {
    hop.isForm = true;
    hop.sent = held(form);
    return;
  }
  const text = kindOf(type) === undefined ? undefined : textOfBytes(bytes);
  hop.sent = text === undefined ? { state: "unsupported" } : held(text);
};

export const endsPosted = (hop: Posting): string | undefined => {
  const { sent, wire } = hop;
  if (sent.state === "held" && hop.sentSize === undefined) {
    const bytes = Buffer.from(sent.text);
    const form = formIn(bytes, typeOf(hop.headers), 0);
    hop.sentSize = bytes.length;
    if (form === undefined) return undefined;
    hop.isForm = true;
    hop.sent = { state: "held", text: form };
    return sent.text;
  }
  if (wire === undefined) return undefined;
  if (sent.state === "unavailable" && wire === 0) hop.sent = { state: "absent" };
  const isEmpty = sent.state === "unavailable" && hop.sentSize === 0;
  const left = Math.max(0, wire - (hop.sentSize ?? 0));
  hop.sentSize = Math.max(wire, hop.sentSize ?? 0);
  if (sent.state === "held" && hop.isForm === true) hop.sent = { state: "held", text: sized(sent.text, left) };
  else if (sent.state === "held" && left > 0) hop.sent = { ...sent, isPart: true };
  else if (isEmpty && left > 0) hop.sent = { state: "unsupported" };
  return undefined;
};
