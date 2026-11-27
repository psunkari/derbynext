// @ts-nocheck -- a dev tool; "typescript" is not a dependency of the project
// A one-off codemod for moving the server's data layer from synchronous
// SQLite to async calls (so it can run on Postgres): adds `await` to calls
// of functions that newly return a promise, and makes the functions they
// sit in async, round after round until nothing changes.
//
//   TYPESCRIPT=/path/to/typescript node scripts/tools/asyncify.ts baseline   # before: which functions are async today
//   TYPESCRIPT=/path/to/typescript node scripts/tools/asyncify.ts run        # after making the seeds async
//
// "Newly" means: returns a promise now, and wasn't in the baseline. Places it
// can't change on its own (constructors, getters, callbacks to array
// methods, generators, type predicates) are listed for a person to fix.

import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, relative } from 'node:path';

const require = createRequire(import.meta.url);
const ts = require(process.env['TYPESCRIPT'] ?? 'typescript') as typeof import('typescript');

const root = resolve(import.meta.dirname, '../..');
const BASELINE = resolve(root, '.asyncify-baseline.json');
const mode = process.argv[2];

function program(): import('typescript').Program {
  const configPath = resolve(root, 'tsconfig.json');
  const config = ts.getParsedCommandLineOfConfigFile(configPath, { typeRoots: [process.env['TYPE_ROOTS'] ?? '/opt/node-tools/node_modules/@types'] },
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: (d) => { throw new Error(String(d.messageText)); } })!;
  return ts.createProgram(config.fileNames, config.options);
}

const ours = (f: import('typescript').SourceFile) => !f.isDeclarationFile && !f.fileName.includes('node_modules');

type Fn = import('typescript').FunctionLikeDeclaration;

/** A stable name for a function: file, and its place among names. */
function keyOf(checker: import('typescript').TypeChecker, decl: import('typescript').Node): string | undefined {
  const file = relative(root, decl.getSourceFile().fileName);
  const named = (decl as { name?: import('typescript').Node }).name;
  let symbol = named ? checker.getSymbolAtLocation(named) : undefined;
  if (!symbol && (ts.isArrowFunction(decl) || ts.isFunctionExpression(decl)) && ts.isVariableDeclaration(decl.parent)) {
    symbol = checker.getSymbolAtLocation(decl.parent.name);
  }
  if (!symbol) return undefined;
  return `${file}::${checker.getFullyQualifiedName(symbol)}`;
}

function returnsPromise(checker: import('typescript').TypeChecker, sig: import('typescript').Signature): boolean {
  const t = checker.getReturnTypeOfSignature(sig);
  const isPromise = (x: import('typescript').Type) => x.getSymbol()?.getName() === 'Promise';
  return isPromise(t) || (t.isUnion() && t.types.some(isPromise));
}

function asyncDeclarations(): Set<string> {
  const p = program();
  const checker = p.getTypeChecker();
  const keys = new Set<string>();
  for (const f of p.getSourceFiles().filter(ours)) {
    const visit = (n: import('typescript').Node) => {
      if (ts.isFunctionLike(n) && 'body' in n) {
        const sig = checker.getSignatureFromDeclaration(n as import('typescript').SignatureDeclaration);
        if (sig && returnsPromise(checker, sig)) {
          const k = keyOf(checker, n);
          if (k) keys.add(k);
        }
      }
      if (ts.isMethodSignature(n) || ts.isPropertySignature(n)) {
        const k = keyOf(checker, n);
        const t = checker.getTypeAtLocation(n);
        if (k && t.getCallSignatures().some((s) => returnsPromise(checker, s))) keys.add(k);
      }
      ts.forEachChild(n, visit);
    };
    visit(f);
  }
  return keys;
}

if (mode === 'baseline') {
  const keys = [...asyncDeclarations()].sort();
  writeFileSync(BASELINE, JSON.stringify(keys, null, 1));
  console.log(`${keys.length} async functions today, in ${relative(root, BASELINE)}`);
  process.exit(0);
}
if (mode !== 'run') throw new Error('asyncify.ts baseline | run');

const baseline = new Set(JSON.parse(readFileSync(BASELINE, 'utf8')) as string[]);
const ARRAY_CALLBACKS = new Set(['map', 'filter', 'forEach', 'some', 'every', 'find', 'findIndex', 'findLast', 'reduce',
  'flatMap', 'sort', 'toSorted', 'reduceRight']);
const manual = new Map<string, string>();

interface Edit { pos: number; end: number; text: string }

function containingFunction(n: import('typescript').Node): Fn | undefined {
  for (let p = n.parent; p; p = p.parent) if (ts.isFunctionLike(p) && 'body' in p) return p as Fn;
  return undefined;
}

/** Whether the call's value is already handled as a promise. */
function handled(call: import('typescript').CallExpression): boolean {
  let n: import('typescript').Node = call;
  while (ts.isParenthesizedExpression(n.parent)) n = n.parent;
  const p = n.parent;
  if (ts.isAwaitExpression(p) || ts.isVoidExpression(p)) return true;
  if (ts.isPropertyAccessExpression(p) && p.expression === n && ['then', 'catch', 'finally'].includes(p.name.text)) return true;
  if (ts.isArrayLiteralExpression(p)) return true;
  if (ts.isCallExpression(p) && p.arguments.includes(n as import('typescript').Expression)) {
    const callee = p.expression.getText();
    if (/^Promise\.(all|allSettled|race|any|resolve)$/.test(callee)) return true;
  }
  return false;
}

/** Wraps in parentheses where `await x` would bind wrongly. */
function needsParens(call: import('typescript').Node): boolean {
  const p = call.parent;
  return (ts.isPropertyAccessExpression(p) && p.expression === call) || (ts.isElementAccessExpression(p) && p.expression === call)
    || (ts.isCallExpression(p) && p.expression === call) || ts.isNonNullExpression(p) || ts.isAsExpression(p) && false;
}

function round(): number {
  const p = program();
  const checker = p.getTypeChecker();
  const edits = new Map<string, Edit[]>();
  const madeAsync = new Set<Fn>();
  const add = (file: string, e: Edit) => { (edits.get(file) ?? edits.set(file, []).get(file)!).push(e); };
  const where = (n: import('typescript').Node) => {
    const f = n.getSourceFile();
    const { line } = f.getLineAndCharacterOfPosition(n.getStart());
    return `${relative(root, f.fileName)}:${line + 1}`;
  };

  for (const f of p.getSourceFiles().filter(ours)) {
    const visit = (n: import('typescript').Node) => {
      if (ts.isCallExpression(n) && !handled(n)) {
        const sig = checker.getResolvedSignature(n);
        const decl = sig?.getDeclaration();
        const k = decl ? keyOf(checker, decl) : undefined;
        if (sig && decl && k && !baseline.has(k) && returnsPromise(checker, sig) && ours(decl.getSourceFile())) {
          const fn = containingFunction(n);
          const blocked = !fn ? 'at top level' : ts.isConstructorDeclaration(fn) ? 'in a constructor'
            : ts.isGetAccessor(fn) || ts.isSetAccessor(fn) ? 'in a getter or setter'
            : fn.asteriskToken ? 'in a generator'
            : fn.type && ts.isTypePredicateNode(fn.type) ? 'in a type predicate'
            : (() => {
              const parent = fn.parent;
              // A callback made async by hand (inside Promise.all) is fine
              const already = fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword);
              if (!already && ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression)
                && ARRAY_CALLBACKS.has(parent.expression.name.text) && parent.arguments.includes(fn as import('typescript').Expression)) {
                return `in a .${parent.expression.name.text}() callback`;
              }
              return undefined;
            })();
          if (blocked) {
            manual.set(where(n), `${n.expression.getText().slice(0, 60)}() ${blocked}`);
          } else {
            const start = n.getStart();
            if (needsParens(n)) {
              add(f.fileName, { pos: start, end: start, text: '(await ' });
              add(f.fileName, { pos: n.getEnd(), end: n.getEnd(), text: ')' });
            } else {
              add(f.fileName, { pos: start, end: start, text: 'await ' });
            }
            madeAsync.add(fn!);
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(f);
  }

  for (const fn of madeAsync) {
    const f = fn.getSourceFile();
    const isAsync = fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword);
    if (!isAsync) {
      let pos: number;
      if (ts.isArrowFunction(fn)) pos = fn.getStart();
      else if (ts.isMethodDeclaration(fn)) pos = fn.name.getStart();
      else if (ts.isFunctionDeclaration(fn) || ts.isFunctionExpression(fn)) {
        pos = fn.getChildren().find((c) => c.kind === ts.SyntaxKind.FunctionKeyword)!.getStart();
      } else {
        manual.set(`${relative(root, f.fileName)}:${f.getLineAndCharacterOfPosition(fn.getStart()).line + 1}`, 'a function that can\'t be async');
        continue;
      }
      add(f.fileName, { pos, end: pos, text: 'async ' });
    }
    if (fn.type && !/^Promise</.test(fn.type.getText())) {
      add(f.fileName, { pos: fn.type.getStart(), end: fn.type.getEnd(), text: `Promise<${fn.type.getText()}>` });
    }
  }

  let count = 0;
  for (const [file, list] of edits) {
    let text = readFileSync(file, 'utf8');
    // Later positions first; at one position, closing text before opening text
    const unique = [...new Map(list.map((e) => [`${e.pos}:${e.end}:${e.text}`, e])).values()];
    unique.sort((a, b) => b.pos - a.pos || (a.text === ')' ? -1 : 1));
    for (const e of unique) text = text.slice(0, e.pos) + e.text + text.slice(e.end);
    writeFileSync(file, text);
    count += unique.length;
  }
  return count;
}

for (let i = 1; i <= 40; i++) {
  const n = round();
  console.log(`round ${i}: ${n} edits`);
  if (n === 0) break;
}
if (manual.size) {
  console.log(`\nTo do by hand (${manual.size}):`);
  for (const [at, what] of [...manual].sort()) console.log(`  ${at}  ${what}`);
}
