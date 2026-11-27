// English plurals for group names ("Den" -> "Dens", "Class" -> "Classes"),
// with DerbyNet's rules so labels read the same as before.

const PLURAL_RULES: [RegExp, string][] = [
  [/(matr|vert|ind)(ix|ex)$/i, '$1ices'],
  [/(ss|sh|ch|x|z)$/i, '$1es'],
  [/([^aeiou])o$/i, '$1oes'],
  [/([^aeiou]|qu)y$/i, '$1ies'],
  [/sis$/i, 'ses'],
  [/(m|l)ouse$/i, '$1ice'],
  [/(t|i)um$/i, '$1a'],
  [/([li])fe?$/i, '$1ves'],
  [/(octop|vir|syllab)us$/i, '$1i'],
  [/(ax|test)is$/i, '$1es'],
  [/([a-rt-z])$/i, '$1s'],
];
const PLURAL_IRREGULAR: Record<string, string> = {
  bus: 'busses', child: 'children', man: 'men', person: 'people', quiz: 'quizzes',
  equipment: 'equipment', fish: 'fish', information: 'information', money: 'money', moose: 'moose',
  news: 'news', rice: 'rice', series: 'series', sheep: 'sheep', species: 'species',
};

export function plural(word: string): string {
  const w = word.replace(/^[ \t\n\r\0\x0B]+|[ \t\n\r\0\x0B]+$/g, '');
  if (Object.hasOwn(PLURAL_IRREGULAR, w)) return PLURAL_IRREGULAR[w];
  for (const [re, rep] of PLURAL_RULES) {
    if (re.test(w)) return w.replace(re, rep);
  }
  return w;
}
