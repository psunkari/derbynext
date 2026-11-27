// Builds what git doesn't contain: the browser bundle (website/assets).
//
//   node scripts/generate.ts

import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const web = join(root, 'website');

console.log('Generating DerbyNext browser assets');

if (!existsSync(join(web, 'js/adapter.js'))) {
  console.warn('  note: website/js/adapter.js missing; camera and replay pages need it (npm install webrtc-adapter)');
}

// Bundle modern TypeScript browser client
try {
  const esbuild = (await import('esbuild' as string)) as { build(o: Record<string, unknown>): Promise<unknown> };
  mkdirSync(join(web, 'assets'), { recursive: true });
  await esbuild.build({
    entryPoints: [join(root, 'apps/web/src/main.ts')],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2020',
    minify: true,
    outfile: join(web, 'assets/derbynext.js'),
  });
  console.log('  bundled apps/web/src/main.ts -> website/assets/derbynext.js');
} catch {
  console.warn('  note: esbuild not available; skipped modern web bundle');
}
