import { flags, win32 } from "../src/windows/ffi.ts";

export const invalidParameter = 87;

const noInstances = 0;

export const failNextPipes = (spared = 0) => {
  const api = win32();
  const { CreateNamedPipeW } = api;
  let left = spared;
  Object.assign(api, {
    CreateNamedPipeW: (...given: Parameters<typeof CreateNamedPipeW>) => {
      const [, openMode] = given;
      const first = (Number(openMode) & flags.fileFlagFirstPipeInstance) !== 0;
      if (first) return CreateNamedPipeW(...given);
      left -= 1;
      return CreateNamedPipeW(...(left >= 0 ? given : given.with(3, noInstances)));
    },
  });
};

export const overwriteLastError = () => void win32().CloseHandle(0n);
