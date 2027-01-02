import type { CredentialName } from "@ownmcp.dev/core/redact";

export const credentialNames: ReadonlyArray<CredentialName> = [
  /^(?!.*(?:page|cursor|next|sync|address)).*(?:token|session|secret|signature|nonce|jwt|credential|assertion|verifier|sessid|apikey)/u,
  /^(?:sid|sig|fbdtsg|devicecode|oobcode|sesskey|mypostkey|formkey|uh|modhash|snlm0e|ticket|formdigestvalue|ppft|statehandle|lsd)$/u,
];

export const issuing = /auth|token|sess|sid|csrf|xsrf|secret|key|jwt|pass|login|credential|signature|ticket|nonce|otp|verif|assertion|(?:^|[_-])(?:pin|code)$/iu;
