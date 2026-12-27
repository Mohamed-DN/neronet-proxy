/**
 * Whether a name could be read as one of our products (ADR 0102). Compared are the letters alone, without accents, case, signs
 * and spaces, and those of other alphabets that look like ours count as ours.
 */
const { PRODUCTS } = require('./products');

/** Only the letters that the names have. An l and an I look the same, so both count as i. */
const LOOKS_LIKE = {
  n: 'пոռηνɴᴎ',
  e: 'еєҽεɛᴇ℮3',
  r: 'гґʀᴦɾя',
  o: 'оοօσᴏө०௦๐໐0',
  t: 'тτᴛ',
  f: 'ғϝƒꜰ',
  s: 'ѕꜱʂ5$',
  i: 'іιɩɪıӏl1|!',
  d: 'ԁɗᴅժđ'
};
const OURS = new Map(Object.entries(LOOKS_LIKE).flatMap(([letter, all]) => [...all].map((one) => [one, letter])));

/** Letters in circles and squares and those of flags, which no normal form turns into letters. */
const inSigns = (sign) => {
  const code = sign.codePointAt(0);
  return String.fromCharCode(97 + (code >= 0x1f1e6 ? code - 0x1f1e6 : (code - 0x1f150) % 32));
};

const lettersOf = (name) =>
  [
    ...name
      .replace(/[\u{1F150}-\u{1F169}\u{1F170}-\u{1F189}\u{1F1E6}-\u{1F1FF}]/gu, inSigns)
      .normalize('NFKD')
      .toLowerCase()
      .replace(/\p{M}/gu, '')
  ]
    .map((letter) => OURS.get(letter) ?? letter)
    .join('')
    .replace(/[^a-z]/g, '');

/** What the code calls them, and what people read. */
const NAMES = Object.entries(PRODUCTS).flat().map(lettersOf);

const looksLikeOurs = (name) => NAMES.some((ours) => lettersOf(name).includes(ours));

module.exports = { looksLikeOurs };
