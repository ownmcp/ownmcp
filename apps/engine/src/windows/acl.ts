import { flags, win32 } from "./ffi.ts";
import { cell, readWide, sidText, wide } from "./pipe.ts";

const trusted = new Set(["S-1-5-18", "S-1-5-32-544", "S-1-3-0", "S-1-3-4"]);

const fullSid = (trustee: string) => {
  if (trustee.startsWith("S-")) return trustee;
  const api = win32();
  const sid = new BigUint64Array(1);
  if (!api.ConvertStringSidToSidW(wide(trustee), sid)) return trustee;
  try {
    return sidText(cell(sid)) ?? trustee;
  } finally {
    api.LocalFree(cell(sid));
  }
};

export const daclOf = (file: string) => {
  const api = win32();
  const descriptor = new BigUint64Array(1);
  if (api.GetNamedSecurityInfoW(wide(file), flags.fileObject, flags.daclSecurityInformation, null, null, new BigUint64Array(1), null, descriptor) !== 0) return undefined;
  try {
    const text = new BigUint64Array(1);
    if (!api.ConvertSecurityDescriptorToStringSecurityDescriptorW(cell(descriptor), flags.sddlRevision1, flags.daclSecurityInformation, text, null)) return undefined;
    try {
      return readWide(cell(text));
    } finally {
      api.LocalFree(cell(text));
    }
  } finally {
    api.LocalFree(cell(descriptor));
  }
};

const accessEntry = /\(([^;()]*);[^;()]*;[^;()]*;[^;()]*;[^;()]*;([^;()]*)[;)]/gu;

const denying = new Set(["D", "OD", "XD"]);

export const othersIn = (sddl: string, user: string) =>
  sddl.includes("NO_ACCESS_CONTROL") || !sddl.includes("D:")
    ? ["S-1-1-0"]
    : [...sddl.matchAll(accessEntry)].flatMap(([, type, sid]) => (type !== undefined && !denying.has(type) && sid !== undefined && !trusted.has(fullSid(sid)) && fullSid(sid) !== user ? [sid] : []));
