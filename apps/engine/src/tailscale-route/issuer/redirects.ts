const loopback = /^http:\/\/(127\.0\.0\.1|\[::1\]|localhost)(?::\d{1,5})?((?:[/?][!$-;=?-Z[\]_a-z~]*)?)$/;

export const redirectOf = (redirect: string) => {
  const [, host, rest] = loopback.exec(redirect) ?? [];
  return host === undefined || rest === undefined || !URL.canParse(redirect) ? undefined : `${host}${rest}`;
};

export const isRegistered = (redirect: string, registered: ReadonlyArray<string>) => {
  const wanted = redirectOf(redirect);
  return wanted !== undefined && registered.some((one) => redirectOf(one) === wanted);
};
