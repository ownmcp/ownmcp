import { win32 } from "./ffi.ts";
import { wide } from "./pipe.ts";

const longestPath = 32_768;

export const shortPathOf = (file: string) => {
  const text = new Uint16Array(longestPath);
  return new TextDecoder("utf-16le").decode(text.subarray(0, win32().GetShortPathNameW(wide(file), text, text.length)));
};
