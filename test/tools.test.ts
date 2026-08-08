import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chdir, cwd } from 'node:process';
import { runTool } from '../src/tools.ts';

// Real filesystem operations in a real temp directory, not stubs -- unlike
// providers.ts's network calls, there is no CI-hostility reason to fake
// these, and a stub would not catch resolveInCwd actually doing what it
// claims against the real filesystem.
const withTempCwd = async (run: () => Promise<void>): Promise<void> => {
  const dir = await mkdtemp(join(tmpdir(), 'vuxiocode-test-'));
  const original = cwd();
  chdir(dir);
  try {
    await run();
  } finally {
    chdir(original);
    await rm(dir, { recursive: true, force: true });
  }
};

test('write_file then read_file round-trips real content', async () => {
  await withTempCwd(async () => {
    await runTool('write_file', { path: 'a.txt', content: 'hello' });
    const result = await runTool('read_file', { path: 'a.txt' });
    assert.equal(result, 'hello');
  });
});

test('write_file creates missing parent directories', async () => {
  await withTempCwd(async () => {
    await runTool('write_file', { path: 'nested/dir/b.txt', content: 'x' });
    const result = await runTool('read_file', { path: 'nested/dir/b.txt' });
    assert.equal(result, 'x');
  });
});

test('list_dir lists what write_file actually created, directories marked with /', async () => {
  await withTempCwd(async () => {
    await runTool('write_file', { path: 'file.txt', content: 'x' });
    await runTool('write_file', { path: 'sub/inner.txt', content: 'x' });
    const result = await runTool('list_dir', { path: '.' });
    assert.equal(result, 'file.txt\nsub/');
  });
});

test('read_file on a missing file returns an error string, does not throw', async () => {
  await withTempCwd(async () => {
    const result = await runTool('read_file', { path: 'nope.txt' });
    assert.match(result, /^error:/);
  });
});

test('a path climbing out of the working directory with .. is refused', async () => {
  await withTempCwd(async () => {
    const result = await runTool('write_file', { path: '../escaped.txt', content: 'x' });
    assert.match(result, /refusing a path outside the current directory/);
  });
});

test('an absolute path is refused even if it happens to point inside the cwd', async () => {
  await withTempCwd(async () => {
    const result = await runTool('write_file', { path: cwd() + '/absolute.txt', content: 'x' });
    assert.match(result, /refusing an absolute path/);
  });
});

test('run_command captures real stdout and the real exit code', async () => {
  await withTempCwd(async () => {
    const result = await runTool('run_command', { command: 'echo hi && exit 7' });
    assert.match(result, /^exit code: 7/);
    assert.match(result, /hi/);
  });
});

test('run_command runs with the working directory as its cwd', async () => {
  await withTempCwd(async () => {
    const result = await runTool('run_command', { command: 'pwd' });
    // Compare realpath-normalised: on macOS, /tmp is a symlink to /private/tmp,
    // and `pwd` inside the spawned shell resolves that where cwd() here does not.
    const { realpath } = await import('node:fs/promises');
    assert.match(result, new RegExp((await realpath(cwd())).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  });
});

test('an unknown tool name is an error string, not a thrown exception', async () => {
  const result = await runTool('delete_everything', {});
  assert.match(result, /unknown tool/);
});
