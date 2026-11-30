import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { claudeRuntime } from '@dudu/oar-adapter';

test('Claude discovers a working desktop CLI after checking manual and standalone installs', { skip: process.platform !== 'darwin' }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'dudu-desktop-claude-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const desktop = join(home, 'Library', 'Application Support', 'Claude', 'claude-code');
  const binary = ['claude.app', 'Contents', 'MacOS', 'claude'];
  const bundled = join(desktop, '2.1.103', 'c4434d650cb3', ...binary);
  const standalone = join(home, '.local', 'bin', 'claude');
  const pinned = join(home, 'custom', 'claude');
  const env = { HOME: home, PATH: '/usr/bin:/bin', OAR_CLAUDE_BIN: null };

  async function executable(path: string, version: string) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `#!/bin/sh\nprintf '%s\\n' '${version}'\n`, { mode: 0o755 });
  }

  await executable(join(desktop, '2.1.98', ...binary), '2.1.98 (Claude Code)');
  await executable(bundled, '2.1.103 (Claude Code)');
  await executable(join(desktop, '2.1.104', ...binary), 'not a Claude Code binary');
  assert.deepEqual(await claudeRuntime.installation({ env }), {
    kind: 'available', via: 'executable', command: bundled, version: '2.1.103 (Claude Code)',
  });

  await executable(standalone, '2.1.102 (Claude Code)');
  const detected = await claudeRuntime.installation({ env });
  assert.ok(detected.kind === 'available' && detected.via === 'executable');
  assert.equal(detected.command, standalone);

  const overridden = { ...env, OAR_CLAUDE_BIN: pinned };
  assert.equal((await claudeRuntime.installation({ env: overridden })).kind, 'not_found');
  await executable(pinned, '2.1.99 (Claude Code)');
  const configured = await claudeRuntime.installation({ env: overridden });
  assert.ok(configured.kind === 'available' && configured.via === 'executable');
  assert.equal(configured.command, pinned);
});
