// Packaging and release checks (S-M5, S-L12, S-L14). Read-only: they inspect the repo files.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const pkg = JSON.parse(read('package.json'));

test('S-M5: engines declares only Node versions with require(esm) and the README states the same requirement', () => {
  assert.equal(pkg.engines.node, '^20.19.0 || >=22.12.0');
  assert.match(read('README.md'), /Node\.js 20\.19\+ \(20\.x\) or 22\.12\+/);
  assert.doesNotMatch(read('README.md'), /Node\.js 18\+/);
});

test('S-M5: the CI matrix tests only supported Node versions (no 18.x)', () => {
  const ci = read('.github/workflows/ci.yml');
  const matrix = ci.match(/node-version:\s*\[([^\]]*)\]/);
  assert.ok(matrix, 'matrix found');
  const versions = matrix[1].split(',').map((v) => v.trim());
  assert.deepEqual(versions, ['20.x', '22.x']);
});

test('S-L14: the npm publish job runs only for v* tags and publishes with provenance', () => {
  const ci = read('.github/workflows/ci.yml');
  const publishIf = ci.match(/publish-npm:[\s\S]*?if:\s*(.+)/);
  assert.ok(publishIf, 'publish job found');
  assert.equal(publishIf[1].trim(), "startsWith(github.ref, 'refs/tags/v')");
  assert.doesNotMatch(ci.split('publish-npm:')[1], /workflow_dispatch/);
  assert.match(ci, /npm publish --access public --provenance/);
});

test('S-L12: CommonJS TypeScript users get index.d.cts through the exports map', () => {
  assert.equal(pkg.exports['.'].require.types, './src/index.d.cts');
  assert.equal(pkg.exports['.'].import.types, './src/index.d.ts');
  assert.ok(existsSync(new URL('../src/index.d.cts', import.meta.url)));
  const dts = read('src/index.d.ts');
  assert.match(dts, /content: string \| null \| Array<Record<string, any>>;/);
  assert.match(dts, /tool_calls\?: Array<Record<string, any>>;/);
  assert.equal(read('src/index.d.cts'), dts, 'the two declaration files stay in step');
});

test('S-L5: reportOutcome and compactSession docs say "recorded" and the stored handoff, never "accepted: false"', () => {
  for (const rel of ['src/index.d.ts', 'src/index.js']) {
    const src = read(rel);
    assert.doesNotMatch(src, /accepted: false/, `${rel} must not describe accepted: false`);
    assert.match(src, /recorded: true/, `${rel} describes recorded: true`);
    assert.match(src, /stores an encrypted handoff/, `${rel} describes the stored handoff`);
  }
});

test('the changelog has a section for the package version, and the exported VERSION matches it', () => {
  assert.ok(read('CHANGELOG.md').includes(`## ${pkg.version} (`));
  assert.ok(read('src/index.js').includes(`VERSION = '${pkg.version}'`));
});
