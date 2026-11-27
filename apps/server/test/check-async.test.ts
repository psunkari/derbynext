// The server's data layer is async: scripts/check-async.ts finds promises
// the type-checker lets through (unawaited, lost in callbacks, spread,
// turned into text). Needs the TypeScript compiler (TYPESCRIPT, or
// "typescript" installed); skipped without it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const typescript = process.env['TYPESCRIPT'] ?? (() => {
  for (const candidate of ['typescript', '/opt/node-tools/node_modules/typescript']) {
    try { return require.resolve(candidate); } catch { /* not here */ }
  }
  return undefined;
})();

test('no promise slips through unawaited', { skip: typescript ? false : 'the TypeScript compiler is not installed' }, () => {
  const script = fileURLToPath(new URL('../../../scripts/check-async.ts', import.meta.url));
  let out = '';
  try {
    out = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', script],
      { env: { ...process.env, TYPESCRIPT: typescript }, encoding: 'utf8', timeout: 240_000 });
  } catch (err) {
    assert.fail(String((err as { stdout?: string }).stdout ?? err));
  }
  assert.match(out, /No unawaited promises/);
});
