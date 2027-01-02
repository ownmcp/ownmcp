import type { CredentialName } from "@ownmcp.dev/core/redact";

export const credentialNames: ReadonlyArray<CredentialName> = [
  /^(?!.*(?:page|cursor|next|sync|address)).*(?:token|session|secret|signature|nonce|jwt|credential|assertion|verifier|sessid|apikey)/u,
  /^(?:sid|sig|fbdtsg|devicecode|oobcode|sesskey|mypostkey|formkey|uh|modhash|snlm0e|ticket|formdigestvalue|ppft|statehandle|lsd)$/u,
  { name: /^(?:pin|tan|cvv|cvc)$/u, value: /\d/u, numbers: true },
  { name: /^(?:otp|totp|passcode|.*(?:verification|verify|security|sms|2fa|mfa|twofactor|otp|login|confirmation|onetime|access|backup|recovery|challenge|auth|authorization|pairing)code)$/u, value: /\S/u, numbers: true },
  { name: /^code$/u, value: /^(?:\d(?:[ -]?\d){3,9}|(?=.*\d)(?=.*[a-z])[\w-]{8,})$/iu, numbers: false },
];

export const codeIn = (value: string): ReadonlyArray<string> => {
  const digits = value.replace(/[ -]/gu, "");
  return /^\d{6,10}$/u.test(digits) ? [...new Set([value, digits])] : [];
};

export const issuing = /auth|token|sess|sid|csrf|xsrf|secret|key|jwt|pass|login|credential|signature|ticket|nonce|otp|verif|assertion|(?:^|[_-])(?:pin|code)$/iu;
