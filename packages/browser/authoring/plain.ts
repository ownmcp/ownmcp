const humpLimit = 15;

const digitLimit = 8;

const short = 4;

const counted = 3;

const year = 4;

export const isWord = (segment: string) => {
  const humps = segment.match(/\p{Lu}?\p{Ll}+|\p{Lu}+/gu) ?? [];
  return humps.join("") === segment && humps.every(({ length }) => length <= humpLimit) && segment.length >= 3 * humps.length;
};

export const isPlain = (value: string): boolean => {
  const segments = value.split(/[^\p{L}\p{N}]+/u).filter((segment) => segment !== "");
  const numbers = segments.filter((segment) => /^\d+$/u.test(segment));
  if (numbers.some(({ length }) => length > (numbers.length < segments.length ? counted : year))) return false;
  const others = segments.filter((segment) => !/^\d+$/u.test(segment) && !isWord(segment));
  return (value.match(/\d/gu)?.length ?? 0) <= digitLimit && others.length <= 1 && others.every(({ length }) => length <= short);
};
