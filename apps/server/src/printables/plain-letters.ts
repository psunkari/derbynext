// A letter's plain form, for a font that lacks the letter itself:
// "Ł" → "L", "ő" → "o", "Ş" → "S" (the letter without its marks).

/** Letters that don't come apart into a plain letter and a mark. */
const PLAIN: Readonly<Record<string, string>> = {
  'Ł': 'L', 'ł': 'l', 'Đ': 'D', 'đ': 'd', 'Ħ': 'H', 'ħ': 'h', 'ı': 'i', 'Ŧ': 'T', 'ŧ': 't',
  'Œ': 'OE', 'œ': 'oe', 'Æ': 'AE', 'æ': 'ae', 'Ø': 'O', 'ø': 'o', 'ß': 'ss', '‐': '-', '−': '-',
  '‘': "'", '’': "'", '“': '"', '”': '"', '–': '-', '—': '-', '…': '...',
};

export function plainLetter(ch: string): string {
  return PLAIN[ch] ?? ch.normalize('NFKD').replace(/\p{M}/gu, '');
}
