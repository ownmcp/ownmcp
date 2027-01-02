import type { Credential, CredentialName } from "@ownmcp.dev/core/redact";
import { isCard } from "./cards.ts";

export const taughtNames: ReadonlyArray<CredentialName> = [
  /^(?!.*(?:page|cursor|next|sync|address)).*(?:token|session|secret|signature|nonce|jwt|credential|assertion|verifier|sessid|apikey)/u,
  /^(?:sid|sig|fbdtsg|devicecode|oobcode|sesskey|mypostkey|formkey|uh|modhash|snlm0e|ticket|formdigestvalue|ppft|statehandle|lsd)$/u,
  { name: /^(?:pin|t?otp|passcode|.*(?:verification|security|sms|2fa|mfa|twofactor|onetime|login|confirmation|backup|recovery|auth(?:entication|orization|orisation)?)code)$/u, value: /^.{4}/su, numbers: true },
  { name: /^(?:token|otp.*|.*otp(?:code|token|value|input|field|number|pin|key)?\d*)$/u, value: /^\d{4,8}$/u, numbers: true },
  { name: /^code$/u, value: /^(?:\d(?:[ -]?\d){3,9}|(?=.*\d)(?=.*[a-z])[\w-]{8,})$/iu, numbers: false },
];

export const credentialNames: ReadonlyArray<CredentialName> = [
  ...taughtNames,
  /(?:turnstile|captcha).{0,32}response|accesskey$|hmac/u,
  { name: /cv[cv]2?(?:code|number|num|no|value)?$|^(?:cc|card)?csc(?:code|number|num|no|value)?$|^securitycode$|auth(?:entication|orization|orisation)?code|card(?!.{0,32}(?:post|zip|country|area|currency|type|error|status)).{0,32}code/u, value: /^\d{3,4}$/u, numbers: true },
  { name: /^(?:(?:cc|.*card)(?:number|num|no)|pan)$/u, value: { test: isCard }, numbers: true },
  { name: /^tan$/u, value: /^\d{4,8}$/u, numbers: true },
];

const isShort = /^(?=\D*\d)\S{4,7}$/u;

export const codesIn = (value: string): ReadonlyArray<Credential> => {
  const digits = value.replace(/[ -]/gu, "");
  const codes = /^\d{4,10}$/u.test(digits) ? [...new Set([value, digits])] : isShort.test(value) ? [value] : [];
  return codes.map((code) => ({ value: code, identified: true, isCode: true }));
};

export const issuing = /auth|token|sess|sid|csrf|xsrf|secret|key|jwt|pass|login|credential|signature|ticket|nonce|otp|verif|assertion|(?:^|[_-])(?:pin|code)$/iu;
