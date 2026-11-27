// Code 128 (code set B) bar patterns, as DerbyNet's printables draw them:
// alternating bar and space widths, in modules.

const PATTERNS = [
  '212222', '222122', '222221', '121223', '121322', '131222', '122213', '122312', '132212', '221213',
  '221312', '231212', '112232', '122132', '122231', '113222', '123122', '123221', '223211', '221132',
  '221231', '213212', '223112', '312131', '311222', '321122', '321221', '312212', '322112', '322211',
  '212123', '212321', '232121', '111323', '131123', '131321', '112313', '132113', '132311', '211313',
  '231113', '231311', '112133', '112331', '132131', '113123', '113321', '133121', '313121', '211331',
  '231131', '213113', '213311', '213131', '311123', '311321', '331121', '312113', '312311', '332111',
  '314111', '221411', '431111', '111224', '111422', '121124', '121421', '141122', '141221', '112214',
  '112412', '122114', '122411', '142112', '142211', '241211', '221114', '413111', '241112', '134111',
  '111242', '121142', '121241', '114212', '124112', '124211', '411212', '421112', '421211', '212141',
  '214121', '412121', '111143', '111341', '131141', '114113', '114311', '411113', '411311', '113141',
  '114131', '311141', '411131', '211412', '211214', '211232', '2331112',
];

const START_B = '211214';
const STOP = '2331112';

/**
 * Bar and space widths for text (characters space through tilde), with its
 * checksum. A character outside that range, or a backtick (its table entry
 * was misspelled), adds no bars and counts as a space in the checksum, as
 * PHP's missing array entries did. (DerbyNet)
 */
export function code128(text: string): number[] {
  let pattern = '';
  let checksum = 104;
  for (let i = 0; i < text.length; ++i) {
    const code = text.charCodeAt(i) - 32;
    const known = code >= 0 && code < 95 && code !== 64;
    const value = known ? code : 0;
    pattern += known ? PATTERNS[value] : '';
    checksum += value * (i + 1);
  }
  pattern += PATTERNS[checksum % 103];
  return [...(START_B + pattern + STOP)].map(Number);
}

/** Total width in modules, counting the quiet zone of ten on each side. */
export function code128Length(widths: readonly number[]): number {
  return widths.reduce((sum, w) => sum + w, 20);
}
