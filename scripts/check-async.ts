// @ts-nocheck -- a dev tool; "typescript" is not a dependency of the project
// Finds promises the type-checker lets through: ones nobody waits for, async
// functions handed to code that expects a plain function (so their work and
// errors are lost), and promises dropped into text or object fields. The
// server's data layer is async (so it can run on Postgres); a missed await
// there changes behaviour silently.
//
//   TYPESCRIPT=/path/to/typescript node scripts/check-async.ts
//
// A line can opt out with a comment saying why: `// fire-and-forget: …`.

import { createRequire } from 'node:module';
import { resolve, relative } from 'node:path';

const require = createRequire(import.meta.url);
const ts = require(process.env['TYPESCRIPT'] ?? 'typescript') as typeof import('typescript');
const root = resolve(import.meta.dirname, '..');

const configPath = resolve(root, 'tsconfig.json');
const config = ts.getParsedCommandLineOfConfigFile(configPath,
  { typeRoots: [process.env['TYPE_ROOTS'] ?? resolve(require.resolve(process.env['TYPESCRIPT'] ?? 'typescript'), '../../../@types')] },
  { ...ts.sys, onUnRecoverableConfigFileDiagnostic: (d) => { throw new Error(String(d.messageText)); } })!;
const program = ts.createProgram(config.fileNames, config.options);
const checker = program.getTypeChecker();

const isPromiseType = (t) => t.getSymbol()?.getName() === 'Promise' || (t.isUnion() && t.types.some(isPromiseType));
const returnsOnlyVoid = (sig) => {
  const t = checker.getReturnTypeOfSignature(sig);
  return (t.flags & ts.TypeFlags.Void) !== 0 && !isPromiseType(t);
};
const optedOut = (n) => {
  const f = n.getSourceFile();
  const line = f.getLineAndCharacterOfPosition(n.getStart()).line;
  const text = f.text.split('\n');
  return /fire-and-forget/.test(text[line] ?? '') || /fire-and-forget/.test(text[line - 1] ?? '');
};

/** node:test's test() and hooks (the runner waits for them), and chains that end in .catch(). */
const handledElsewhere = (e) => {
  // Kept to wait for later (this.#done = …)
  if (ts.isBinaryExpression(e) && [ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken].includes(e.operatorToken.kind)) return true;
  if (!ts.isCallExpression(e)) return false;
  const callee = e.expression;
  if (ts.isIdentifier(callee) && ['test', 'it', 'describe', 'suite', 'before', 'after', 'beforeEach', 'afterEach'].includes(callee.text)) return true;
  if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'catch') return true;
  if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'then' && e.arguments.length >= 2) return true;
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === 't' && callee.name.text === 'test') return true;
  return false;
};

const problems: string[] = [];
const report = (n, what) => {
  if (optedOut(n)) return;
  const f = n.getSourceFile();
  const { line } = f.getLineAndCharacterOfPosition(n.getStart());
  problems.push(`${relative(root, f.fileName)}:${line + 1}  ${what}: ${n.getText().split('\n')[0].slice(0, 90)}`);
};

for (const file of program.getSourceFiles()) {
  // The server (the browser's code isn't on the data layer)
  const rel = relative(root, file.fileName);
  if (file.isDeclarationFile || !(rel.startsWith('apps/server/') || rel.startsWith('scripts/')) || rel.startsWith('scripts/tools/asyncify')
    || rel === 'scripts/check-async.ts') continue;
  const visit = (n) => {
    // 1. A promise as a statement on its own: nobody waits for it, and its errors go nowhere
    if (ts.isExpressionStatement(n) && isPromiseType(checker.getTypeAtLocation(n.expression)) && !handledElsewhere(n.expression)) {
      report(n, 'not awaited');
    }
    // 2. An async function where a plain function is expected (a callback whose result is ignored)
    if ((ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && n.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) {
      const contextual = checker.getContextualType(n);
      const sigs = contextual?.getCallSignatures() ?? [];
      if (sigs.length && sigs.every(returnsOnlyVoid)) report(n, 'async callback where nothing waits for it');
    }
    // 3. A method that's async where its base class or interface says it returns a plain value
    if (ts.isMethodDeclaration(n) && n.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) && ts.isClassLike(n.parent)) {
      const name = n.name.getText();
      const heritage = n.parent.heritageClauses?.flatMap((h) => h.types) ?? [];
      for (const h of heritage) {
        const base = checker.getTypeAtLocation(h);
        const member = base.getProperty(name);
        const decl = member?.valueDeclaration ?? member?.declarations?.[0];
        if (!decl) continue;
        const sigs = checker.getTypeOfSymbolAtLocation(member, decl).getCallSignatures();
        if (sigs.length && sigs.every(returnsOnlyVoid)) report(n.name, `async, but ${h.getText()} says it returns nothing`);
      }
    }
    // 6. A promise returned from inside try without await: its catch and finally run before it settles
    if (ts.isReturnStatement(n) && n.expression && isPromiseType(checker.getTypeAtLocation(n.expression))
      && !ts.isAwaitExpression(n.expression)) {
      for (let p = n.parent; p && !ts.isFunctionLike(p); p = p.parent) {
        if (ts.isBlock(p) && ts.isTryStatement(p.parent) && p.parent.tryBlock === p) {
          report(n, 'returned from try without await');
          break;
        }
      }
    }
    // 7. A promise spread into an object or array (it spreads as nothing), or cast away
    if ((ts.isSpreadAssignment(n) || ts.isSpreadElement(n))) {
      let inner = n.expression;
      while (ts.isParenthesizedExpression(inner) || ts.isAsExpression(inner) || ts.isTypeAssertionExpression(inner)) inner = inner.expression;
      if (isPromiseType(checker.getTypeAtLocation(inner))) report(n, 'a promise spread');
    }
    if ((ts.isAsExpression(n) || ts.isTypeAssertionExpression(n)) && isPromiseType(checker.getTypeAtLocation(n.expression))
      && !isPromiseType(checker.getTypeAtLocation(n))) {
      report(n, 'a promise cast to something else');
    }
    // 4. A promise turned into text
    if (ts.isTemplateSpan(n) && isPromiseType(checker.getTypeAtLocation(n.expression))) report(n.expression, 'a promise in text');
    // A promise is always true: `!promise`, `if (promise)`, `a && promise` test nothing
    // (only a value that is always a promise: one that may be undefined is a fine test)
    const isCondition = (e) => {
      if (!e) return false;
      const t = checker.getTypeAtLocation(e);
      return isPromiseType(t) && !(t.isUnion() && t.types.some((m) => (m.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)) !== 0));
    };
    if (ts.isPrefixUnaryExpression(n) && n.operator === ts.SyntaxKind.ExclamationToken && isCondition(n.operand)) report(n.operand, 'a promise as a condition');
    if ((ts.isIfStatement(n) || ts.isWhileStatement(n) || ts.isConditionalExpression(n)) && isCondition(n.expression ?? n.condition)) {
      report(n.expression ?? n.condition, 'a promise as a condition');
    }
    if (ts.isBinaryExpression(n) && (n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken || n.operatorToken.kind === ts.SyntaxKind.BarBarToken)
      && isCondition(n.left)) report(n.left, 'a promise as a condition');
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      for (const side of [n.left, n.right]) if (isPromiseType(checker.getTypeAtLocation(side))) report(side, 'a promise added to text');
    }
    // 5. A promise as an object's field or an array's element (it would be sent or stored as {})
    if (ts.isPropertyAssignment(n) && isPromiseType(checker.getTypeAtLocation(n.initializer))) {
      const target = checker.getContextualType(n.initializer);
      if (!target || !isPromiseType(target)) report(n, 'a promise in an object');
    }
    if (ts.isShorthandPropertyAssignment(n) && isPromiseType(checker.getTypeAtLocation(n.name))) report(n, 'a promise in an object');
    ts.forEachChild(n, visit);
  };
  visit(file);
}

if (problems.length) {
  console.log(problems.join('\n'));
  console.log(`\n${problems.length} place(s) where a promise slips through.`);
  process.exitCode = 1;
} else {
  console.log('No unawaited promises.');
}
