import { dlopen, FFIType as T } from "bun:ffi";

export const { GetLastError: lastError } = dlopen("kernel32.dll", {
  GetLastError: { args: [], returns: T.u32 },
}).symbols;

export const check = <A>(value: A, operation: string): NonNullable<A> => {
  if (!value) throw new Error(`${operation} failed with error ${lastError()}`);
  return value;
};

export const view = (size: number) => new DataView(new ArrayBuffer(size));

export const handleAt = (buffer: DataView, offset = 0) => buffer.getBigUint64(offset, true);

export const wide = (text: string) => Buffer.from(`${text}\0`, "utf16le");

const quote = (argument: string) => `"${argument.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, "$&$&")}"`;

export const commandLine = (executable: string, args: ReadonlyArray<string>) => wide([executable, ...args].map(quote).join(" "));
