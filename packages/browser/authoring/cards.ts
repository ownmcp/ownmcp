export const isCard = (text: string) => {
  if (!/^\s*\d(?:[ +-]?\d){12,18}\s*$/u.test(text)) return false;
  const digits = Array.from(text.replace(/\D/gu, ""), Number).toReversed();
  return digits.reduce((sum, digit, place) => sum + (place % 2 === 0 ? digit : digit * 2 - (digit > 4 ? 9 : 0)), 0) % 10 === 0;
};

export const cardSpellings = (text: string): ReadonlyArray<string> => {
  const digits = text.replace(/\D/gu, "");
  const groups = (digits.length === 15 ? /^(\d{4})(\d{6})(\d{5})$/u.exec(digits)?.slice(1) : digits.match(/\d{1,4}/gu)) ?? [];
  return [...new Set([text.trim(), ...["", " ", "-"].map((between) => groups.join(between))])];
};
