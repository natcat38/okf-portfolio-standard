#!/usr/bin/env node
// Self-test: runs the validator on every fixture and the pre-commit hook in a
// throwaway repo. `npm run selftest` and CI both call this file, so a local run
// proves what CI proves. A failing fixture must name each expected error, so a
// rule that silently stops firing is caught even while other rules still fail.
// A new rule needs its message listed here.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const validator = path.join(root, 'bin', 'okf-validate.mjs');
// The space in the name keeps path quoting honest.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'okf selftest '));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

// The size caps need big files, so this bundle is written here, not committed.
// It also holds a `.md` link that points at a directory.
const generated = path.join(tmp, 'generated', 'knowledge');
fs.mkdirSync(path.join(generated, 'folder.md'), { recursive: true });
fs.writeFileSync(path.join(generated, 'index.md'), '- [folder](./folder.md)\n'.repeat(61));
fs.writeFileSync(path.join(generated, 'big.md'), 'x'.repeat(8193));

// No `expect` means the fixture must pass. Bare knowledge/ dirs exercise bundle
// rules alone; repo roots are the only way to exercise rules 12 and 13.
const cases = [
  { fixture: 'tests/fixtures/good/knowledge' },
  { fixture: 'tests/fixtures/repo-good' },
  {
    fixture: 'tests/fixtures/bad/knowledge',
    expect: [
      'index.md: reserved file must NOT contain YAML frontmatter',
      'index.md: broken internal link: /domain/ghost.md',
      'index.md: broken internal link: ./domain/Orphan.md',
      'domain/orphan.md: orphan concept',
      'domain/BadName.md: filename must be kebab-case',
      'domain/BadName.md: timestamp is not valid ISO 8601: "last Tuesday"',
      'domain/no-frontmatter.md: missing YAML frontmatter',
      'domain/unterminated.md: frontmatter block is not closed',
      ...['type', 'title', 'description', 'timestamp', 'resource', 'tags'].map(
        (key) => `domain/no-fields.md: frontmatter missing required field: ${key}`,
      ),
      'domain/malformed.md: frontmatter missing required field: description',
      'domain/malformed.md: timestamp is not valid ISO 8601: "2026-02-31"',
      'title: quoted value is not closed',
      'duplicate key: resource',
      'tags: inline list is not closed with ]',
      'summary: unquoted value contains ": "',
      'notes: block scalars',
      'unreadable line: "no colon here"',
      'links: list item unquoted value contains ": "',
      'aliases: list item unquoted value contains ": "',
    ],
  },
  {
    fixture: 'tests/fixtures/repo-bad',
    expect: [
      'CLAUDE.md is 65 lines, exceeds 60-line cap',
      'source directory declares no purpose: web/src/components',
    ],
  },
  {
    fixture: 'tests/fixtures/repo-empty',
    expect: [
      'index.md: required reserved file is missing',
      'bundle has no concept files',
      'FILE-MAP.md: required file is missing',
      'log.md: log heading is not a valid ISO 8601 date: "2026-13-01"',
    ],
  },
  {
    fixture: generated,
    name: 'generated bundle',
    expect: [
      'index.md: index.md is 61 lines, exceeds 60-line cap',
      'index.md: broken internal link: ./folder.md',
      'big.md: concept file is 8193 bytes, exceeds 8192-byte cap',
    ],
  },
  { fixture: 'tests/fixtures', name: 'a directory with no bundle', expect: ['no knowledge/ bundle found'] },
];

let failed = 0;
function report(name, problems, out) {
  if (problems.length) {
    failed++;
    console.log(`✗ ${name}\n${problems.map((p) => `    ${p}`).join('\n')}\n${out}`);
  } else console.log(`✓ ${name}`);
}

for (const { fixture, name = fixture, expect } of cases) {
  const r = spawnSync(process.execPath, [validator, fixture], { cwd: root, encoding: 'utf8' });
  const out = `${r.stdout}${r.stderr}`;
  const problems = (expect ?? []).filter((e) => !out.includes(e)).map((e) => `missing error: ${e}`);
  if ((r.status === 0) === Boolean(expect)) {
    problems.unshift(`expected ${expect ? 'fail' : 'pass'}, got exit ${r.status}`);
  }
  report(`${name} ${expect ? 'fails' : 'passes'} as expected`, problems, out);
}

// hooks/pre-commit must find the validator clone that sits next to the main
// checkout, both from that checkout and from a linked worktree.
// GIT_* is dropped so these commands cannot reach the repo that runs this test.
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))),
  GIT_CONFIG_GLOBAL: path.join(tmp, 'gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'selftest',
  GIT_AUTHOR_EMAIL: 'selftest@example.invalid',
  GIT_COMMITTER_NAME: 'selftest',
  GIT_COMMITTER_EMAIL: 'selftest@example.invalid',
};
const git = (cwd, ...args) => spawnSync('git', args, { cwd, env, encoding: 'utf8' });

const consumer = path.join(tmp, 'consumer');
const worktree = path.join(consumer, '.claude', 'worktrees', 'w');
const hook = path.join(consumer, '.githooks', 'pre-commit');
fs.cpSync(path.join(root, 'bin'), path.join(tmp, 'okf-portfolio-standard', 'bin'), { recursive: true });
fs.cpSync(path.join(root, 'tests/fixtures/repo-good'), consumer, { recursive: true });
fs.mkdirSync(path.dirname(hook));
fs.copyFileSync(path.join(root, 'hooks', 'pre-commit'), hook);
fs.chmodSync(hook, 0o755);
for (const args of [
  ['init', '-q'],
  ['add', '-A'],
  ['commit', '-qm', 'init'],
  ['worktree', 'add', '-q', worktree],
  ['config', 'core.hooksPath', '.githooks'],
]) {
  const r = git(consumer, ...args);
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
}
// Break the bundle in the worktree only: the hook must read the worktree's files.
fs.appendFileSync(path.join(worktree, 'CLAUDE.md'), 'filler\n'.repeat(60));

for (const { name, cwd, blocks, says } of [
  { name: 'hook allows a conforming main checkout', cwd: consumer, blocks: false, says: 'conforms' },
  { name: 'hook blocks a bad bundle in a linked worktree', cwd: worktree, blocks: true, says: 'exceeds 60-line cap' },
]) {
  const r = git(cwd, 'commit', '--allow-empty', '-m', 'x');
  const out = `${r.stdout}${r.stderr}`;
  const problems = [];
  if ((r.status !== 0) !== blocks) problems.push(`expected commit to be ${blocks ? 'blocked' : 'allowed'}`);
  if (!out.includes(says)) problems.push(`validator did not report: ${says}`);
  report(name, problems, out);
}

process.exit(failed ? 1 : 0);
