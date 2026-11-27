// Which DerbyNext this is: the branch's release series, the commit count, and
// the build date. The single-file build bakes it in; otherwise it comes from
// git, the same way scripts/generate.ts stamps DerbyNet's version files.

import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface Version {
  /** "dev" on main, otherwise the branch name. */
  branch: string;
  /** Commits on HEAD. */
  revision: number;
  commit: string;
  /** e.g. "November 16 2026" (the format DerbyNet's Ant build used). */
  date: string;
}

declare const DERBYNEXT_VERSION: Version | undefined;

export function gitVersion(repoRoot: string, now = new Date()): Version {
  const git = (...args: string[]): string => {
    try {
      return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      return '';
    }
  };
  const branch = git('rev-parse', '--abbrev-ref', 'HEAD') || 'dev';
  const dirty = git('status', '--short') ? '-modified' : '';
  return {
    branch: branch === 'master' || branch === 'main' ? 'dev' : branch,
    revision: Number(git('rev-list', 'HEAD', '--count') || '0'),
    commit: (git('rev-parse', 'HEAD') || 'unknown') + dirty,
    date: now.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }).replace(',', ''),
  };
}

let cached: Version | undefined;

export function version(): Version {
  if (typeof DERBYNEXT_VERSION !== 'undefined') return DERBYNEXT_VERSION;
  cached ??= gitVersion(join(dirname(fileURLToPath(import.meta.url)), '../../..'));
  return cached;
}
