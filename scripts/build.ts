// Builds DerbyNext as a single executable (Node's single executable
// applications): bundle the server into one CommonJS file, embed the
// reschedule worker as source text, generate the SEA blob, and inject it into
// a copy of the node binary.
//
//   node scripts/build.ts            bundle + blob + executable (needs postject)
//   node scripts/build.ts --no-inject   bundle + blob only
//
// Uses the esbuild and postject packages (devDependencies). ESBUILD can name an
// esbuild binary to use instead of the package.
// Output goes to dist/.

import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join, relative, sep } from 'node:path';
import { MANIFEST_ASSET, staticPath } from '../apps/server/src/http/static-files.ts';
import { gitVersion } from '../apps/server/src/version.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const dist = join(root, 'dist');
const inject = !process.argv.includes('--no-inject');

// The browser bundle isn't in git: make it so it's embedded too
execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(root, 'scripts/generate.ts')], { stdio: 'inherit' });

interface EsbuildApi {
  build(options: Record<string, unknown>): Promise<unknown>;
}

/** Whether a package is installed (PDFKit is optional when building locally). */
function installed(name: string): boolean {
  try {
    createRequire(join(root, 'package.json')).resolve(name);
    return true;
  } catch {
    return false;
  }
}

/**
 * PDFKit and the font libraries it uses read data files next to their
 * modules (fs.readFileSync(__dirname + '/data/Helvetica.afm')), which a
 * bundle doesn't have; this puts the files' contents in their place.
 */
const inlineDataFiles = {
  name: 'inline-data-files',
  setup(build: { onLoad(o: { filter: RegExp }, f: (a: { path: string }) => { contents: string; loader: string }): void }) {
    build.onLoad({ filter: /[\\/]node_modules[\\/](pdfkit|fontkit|linebreak|unicode-properties|unicode-trie)[\\/].*\.c?js$/ }, (args) => {
      let count = 0;
      const contents = readFileSync(args.path, 'utf8').replace(
        /\b(?:fs|_fs|fs__default|fs\.default|\w+\.default)\.readFileSync\(\s*__dirname\s*\+\s*(['"])([^'"]+)\1\s*(?:,\s*(['"])(utf-?8)\3\s*)?\)/g,
        (_m, _q, file: string, _q2, utf8: string | undefined) => {
          ++count;
          const data = readFileSync(join(dirname(args.path), file));
          return utf8 ? JSON.stringify(data.toString('utf8')) : `Buffer.from(${JSON.stringify(data.toString('base64'))}, 'base64')`;
        });
      if (count) console.log(`inlined ${count} data files into ${relative(root, args.path)}`);
      return { contents, loader: 'js' };
    });
  },
};

async function bundle(entry: string, outfile: string, define: Record<string, string>): Promise<void> {
  const external = installed('pdfkit') ? [] : ['pdfkit'];
  if (external.length) console.warn('pdfkit is not installed: this build makes no printables');
  // The single-file DerbyNext keeps races in SQLite files; Postgres is for the hosted version
  external.push('pg');
  if (process.env.ESBUILD) {
    execFileSync(process.env.ESBUILD, [entry, '--bundle', '--platform=node', '--format=cjs', '--target=node22',
      '--log-level=warning', `--outfile=${outfile}`, ...Object.entries(define).map(([k, v]) => `--define:${k}=${v}`),
      ...external.map((e) => `--external:${e}`)],
    { stdio: 'inherit' });
    return;
  }
  const esbuild = (await import('esbuild' as string)) as EsbuildApi;
  await esbuild.build({
    entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', target: 'node22',
    logLevel: 'warning', outfile, define, external, plugins: [inlineDataFiles],
  });
}

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist);

// 1. The worker, bundled on its own, then embedded in the server as a string.
const workerFile = join(dist, 'reschedule-worker.cjs');
await bundle(join(root, 'apps/server/src/derbynet/reschedule-worker.ts'), workerFile, { 'import.meta.url': 'undefined' });
const workerSource = readFileSync(workerFile, 'utf8');

// 2. The server, with the worker source defined as a constant. import.meta.url
//    only appears on code paths the embedded worker replaces.
const buildId = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
const serverFile = join(dist, 'derbynext.cjs');
await bundle(join(root, 'apps/server/src/main.ts'), serverFile, {
  DERBYNEXT_RESCHEDULE_WORKER: JSON.stringify(workerSource),
  DERBYNEXT_BUILD_ID: JSON.stringify(buildId),
  DERBYNEXT_VERSION: JSON.stringify(gitVersion(root)),
  'import.meta.url': 'undefined',
});
rmSync(workerFile);

// 2b. With PDFKit, check its data files make it into a bundle: bundle a small
//     drawing and run it away from node_modules.
if (installed('pdfkit')) {
  const smoke = join(dist, 'pdfkit-smoke.cjs');
  await bundle(join(root, 'scripts/tools/pdfkit-smoke.ts'), smoke, { 'import.meta.url': 'undefined' });
  const away = mkdtempSync(join(tmpdir(), 'derbynext-smoke-'));
  copyFileSync(smoke, join(away, 'smoke.cjs'));
  execFileSync(process.execPath, [join(away, 'smoke.cjs'), join(root, 'website'), join(dist, 'pdfkit-smoke.pdf')],
    { cwd: away, stdio: 'inherit' });
  rmSync(away, { recursive: true, force: true });
  rmSync(smoke);
}

// 2c. Bundle modern TypeScript browser client for ES2020+ browsers.
{
  const entry = join(root, 'apps/web/src/main.ts');
  const outfile = join(root, 'website/assets/derbynext.js');
  mkdirSync(join(root, 'website/assets'), { recursive: true });
  if (process.env.ESBUILD) {
    execFileSync(process.env.ESBUILD, [entry, '--bundle', '--format=esm', '--platform=browser', '--target=es2020',
      '--minify', '--log-level=warning', `--outfile=${outfile}`], { stdio: 'inherit' });
  } else {
    const esbuild = (await import('esbuild' as string)) as { build(o: Record<string, unknown>): Promise<unknown> };
    await esbuild.build({
      entryPoints: [entry], bundle: true, format: 'esm', platform: 'browser', target: 'es2020', minify: true, outfile,
    });
  }
}

// 3. The browser files the server serves, embedded as assets.
const website = join(root, 'website');
const assets: Record<string, string> = {};
for (const entry of readdirSync(website, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile()) continue;
  const rel = relative(website, join(entry.parentPath, entry.name));
  const urlPath = rel.split(sep).join('/');
  // Browser files, plus the pictures and fonts printables draw with (and the fonts' license)
  const printable = /^print\/docs\/.*\.(png|jpg)$/.test(urlPath) || /^fonts\/[^/]+\.(z|txt)$/.test(urlPath);
  if (printable || staticPath('/' + urlPath) !== undefined) assets[`website/${urlPath}`] = join(website, rel);
}
// DerbyNet's build fetches webrtc's adapter.js (for the replay and camera
// pages); here it comes from the webrtc-adapter package when that's installed.
try {
  const adapter = createRequire(join(root, 'package.json')).resolve('webrtc-adapter/out/adapter.js');
  assets['website/js/adapter.js'] = adapter;
} catch {
  console.warn('webrtc-adapter is not installed: the replay and camera pages will lack js/adapter.js');
}

// Every website file's name, for listing folders (image sets, kiosk pages)
const manifest = readdirSync(website, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile()).map((e) => relative(website, join(e.parentPath, e.name)).split(sep).join('/'))
  .filter((p) => !/^local\//.test(p)).sort();
const manifestFile = join(dist, 'website-manifest.json');
writeFileSync(manifestFile, JSON.stringify(manifest));
assets[MANIFEST_ASSET] = manifestFile;
console.log(`embedding ${Object.keys(assets).length} website files`);

// 4. The SEA blob.
const blob = join(dist, 'derbynext.blob');
const config = join(dist, 'sea-config.json');
writeFileSync(config, JSON.stringify({
  main: serverFile,
  output: blob,
  disableExperimentalSEAWarning: true,
  useCodeCache: false,
  assets,
}, null, 2));
execFileSync(process.execPath, ['--experimental-sea-config', config], { stdio: 'inherit' });

// 5. The executable: a copy of this node binary with the blob injected.
if (inject) {
  const exe = join(dist, process.platform === 'win32' ? 'derbynext.exe' : 'derbynext');
  copyFileSync(process.execPath, exe);
  if (process.platform === 'darwin') execFileSync('codesign', ['--remove-signature', exe], { stdio: 'inherit' });
  const { inject: injectBlob } = (await import('postject' as string)) as {
    inject(file: string, name: string, data: Buffer, options: Record<string, unknown>): Promise<void>;
  };
  await injectBlob(exe, 'NODE_SEA_BLOB', readFileSync(blob), {
    sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
    ...(process.platform === 'darwin' ? { machoSegmentName: 'NODE_SEA' } : {}),
  });
  if (process.platform === 'darwin') execFileSync('codesign', ['--sign', '-', exe], { stdio: 'inherit' });
  console.log(`built ${exe}`);
} else {
  console.log(`built ${serverFile} and ${blob} (not injected)`);
}
