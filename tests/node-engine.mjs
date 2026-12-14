// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
export const results = join(root, 'build', 'test-results');
const cli = fileURLToPath(import.meta.resolve('@dsdweb/engine/node'));

export function replay(label, fixture, args) {
  mkdirSync(results, { recursive: true });
  const cwd = mkdtempSync(join(results, `${label}-`));
  const metadata = join(root, 'third_party', 'dsd-neo', 'tests', 'fixtures', 'iq', `${fixture}.iq.json`);
  const run = spawnSync(process.execPath, [cli, '--frontend', 'none', ...args, '--iq-replay', metadata], {
    cwd, maxBuffer: 64 * 1024 * 1024, timeout: 120_000,
  });
  const log = (run.stderr ?? Buffer.alloc(0)).toString().replace(/\x1b\[[0-9;]*m/g, '');
  writeFileSync(join(cwd, 'stderr.log'), log);
  if (run.error) throw run.error;
  assert.equal(run.status, 0, `${label}: decoder did not exit cleanly; see ${cwd}`);
  return { log, stdout: run.stdout };
}
