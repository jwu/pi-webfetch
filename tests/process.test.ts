import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';

import { runScraplingFetch, SCRAPLING_COMMAND_TIMEOUT_MS } from '../extensions/cli/scrapling.ts';
import { persistFullContent, runProcess } from '../extensions/shared.ts';

const cwd = process.cwd();
const posix = { skip: process.platform === 'win32' };

describe('runProcess', () => {
  it('does not spawn an already cancelled command', async () => {
    const result = await runProcess('nonexistent-webfetch-command', [], {
      cwd,
      signal: AbortSignal.abort(),
    });
    assert.equal(result.aborted, true);
    assert.equal(result.timedOut, false);
    assert.equal(result.exitCode, null);
  });

  it('escalates a timeout when SIGTERM is ignored and keeps partial output', posix, async () => {
    const lines: string[] = [];
    const result = await runProcess(
      '/bin/sh',
      ['-c', `trap '' TERM; printf 'partial'; printf 'warning' >&2; exec sleep 10`],
      {
        cwd,
        timeoutMs: 200,
        onStdoutLine: (line) => lines.push(line),
      },
    );
    assert.equal(result.timedOut, true);
    assert.equal(result.aborted, false);
    assert.equal(result.stdout, 'partial');
    assert.equal(result.stderr, 'warning');
    assert.deepEqual(lines, ['partial']);
    assert.notEqual(result.exitCode, 0);
  });

  it('kills descendants holding open pipes on abort', posix, async () => {
    const controller = new AbortController();
    const result = await runProcess(
      '/bin/sh',
      ['-c', `sleep 10 & pid=$!; trap '' TERM; echo $pid; wait $pid`],
      {
        cwd,
        timeoutMs: 2000,
        signal: controller.signal,
        onStdoutLine: () => controller.abort(),
      },
    );
    assert.equal(result.aborted, true);
    assert.equal(result.timedOut, false);
    const pid = Number(result.stdout.trim());
    assert.ok(pid > 0);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  });
});

describe('Scrapling command', () => {
  it('limits each strategy separately', () => {
    assert.deepEqual(SCRAPLING_COMMAND_TIMEOUT_MS, {
      fetcher: 15_000,
      stealthy: 30_000,
      remote: 20_000,
    });
  });

  it(
    'removes intermediate directories on success, failure and abort, preserving saved content',
    posix,
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'test-scrapling-'));
      const saved = await persistFullContent('full output', 'md');
      const path = process.env.PATH;
      try {
        process.env.PATH = `${dir}:${path}`;
        for (const action of ['success', 'failure', 'abort']) {
          writeFileSync(
            join(dir, 'scrapling'),
            `#!/bin/sh
printf '%s' "$PI_WEBFETCH_OUTPUT" > output-path
case ${action} in
  success) printf '%s' '{"ok":true,"content":"page"}' > "$PI_WEBFETCH_OUTPUT" ;;
  failure) exit 1 ;;
  abort) echo '__PI_WEBFETCH_PROGRESS__{"phase":"trying","message":"ready"}'; exec sleep 10 ;;
esac
`,
            { mode: 0o755 },
          );
          const controller = new AbortController();
          const result = await runScraplingFetch({
            cwd: dir,
            url: 'https://example.com',
            strategies: ['fetcher'],
            signal: controller.signal,
            onProgress: ({ phase }) => {
              if (phase === 'trying') controller.abort();
            },
          });
          assert.equal(result.ok, action === 'success');
          if (action === 'success') assert.equal(result.content, 'page');
          if (action === 'abort') assert.match(result.errors[0].error, /aborted/);
          assert.equal(result.outputPath, undefined);
          const output = readFileSync(join(dir, 'output-path'), 'utf8');
          assert.equal(existsSync(dirname(output)), false);
          assert.equal(readFileSync(saved, 'utf8'), 'full output');
        }
      } finally {
        if (path === undefined) delete process.env.PATH;
        else process.env.PATH = path;
        rmSync(dir, { recursive: true, force: true });
        rmSync(dirname(saved), { recursive: true, force: true });
      }
    },
  );
});
