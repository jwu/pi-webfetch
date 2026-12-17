import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { normalizeDomains, isPreferredDomain } from '../extensions/sites.ts';
import { runScraplingFetch } from '../extensions/cli/scrapling.ts';
import { createWebFetchTool, type WebFetchRunner } from '../extensions/index.ts';

const ctx = { cwd: process.cwd(), isProjectTrusted: () => false };
const url = 'https://example.com/page';
const remoteSession = {
  cdpUrl: 'ws://localhost:9222/devtools/browser/secret-token',
  reuseContext: true,
  preferredDomains: ['example.org'],
};

it('tries RemoteSession only after previous strategies fail and applies the same quality checks', async () => {
  for (const usable of [true, false]) {
    const calls: string[] = [];
    const runner: WebFetchRunner = async (options) => {
      const strategy = options.strategies![0];
      calls.push(strategy);
      assert.deepEqual(
        options.remoteSession,
        strategy === 'remote' ? { ...remoteSession, reuseContext: false } : undefined,
      );
      return {
        ok: true,
        mode: 'html',
        url,
        strategy,
        content: usable && strategy === 'remote' ? 'Recovered article' : 'Loading...',
        errors: [],
      };
    };
    const tool = createWebFetchTool(
      runner,
      () => ({ remoteSession, useDefuddle: true }),
      async (html) => html,
    );
    const result = await tool.execute('test', { url }, undefined, undefined, ctx);
    assert.deepEqual(calls, ['fetcher', 'stealthy', 'remote']);
    assert.equal(result.details.phase, usable ? 'done' : 'failed');
    assert.equal(result.details.fallback?.provider, usable ? undefined : 'browser-mcp');
    assert.doesNotMatch(JSON.stringify(result), /secret-token/);
  }
});

it('matches exact hosts and subdomains, rejecting lookalikes and malformed entries', () => {
  const domains = normalizeDomains([
    '  Example.COM. ',
    'example.com',
    '例子.中国',
    'https://bad.com',
    '*.com',
    'com',
    '',
    null,
    '127.0.0.1',
  ]);
  assert.deepEqual(domains, ['example.com', 'xn--fsqu00a.xn--fiqs8s', '127.0.0.1']);
  for (const target of [
    'https://example.com',
    'https://a.example.com.:443/',
    'https://例子.中国',
    'http://127.0.0.1:8080',
  ])
    assert.ok(isPreferredDomain(target, domains));
  for (const target of [
    'https://notexample.com',
    'https://example.com.evil.net',
    'https://example.com@evil.net',
    'https://evil.net/?example.com',
    'ftp://example.com',
  ])
    assert.equal(isPreferredDomain(target, domains), false);
});

it('tries preferred sites once before native, including browser-only sites', async () => {
  for (const target of ['https://sub.example.org/post', 'https://x.com/post']) {
    for (const reuseContext of [true, false]) {
      const runner: WebFetchRunner = async (opts) => {
        assert.deepEqual(opts.strategies, ['remote']);
        assert.equal(opts.remoteSession?.reuseContext, reuseContext);
        return {
          url: target,
          ok: true,
          mode: 'html',
          content: 'Full content',
          strategy: 'remote',
          errors: [],
        };
      };
      const tool = createWebFetchTool(
        runner,
        () => ({
          remoteSession: {
            ...remoteSession,
            reuseContext,
            preferredDomains: ['example.org', 'x.com'],
          },
        }),
        async (s) => s,
        undefined,
        undefined,
        undefined,
        async () => assert.fail('unexpected native request'),
      );
      const result = await tool.execute('test', { url: target }, undefined, undefined, ctx);
      assert.equal(result.details.strategy, 'remote');
      assert.deepEqual(result.details.errors, []);
    }
  }
});

it('falls back to public HTTP after failed or redirected preferred requests', async () => {
  for (const redirect of [true, false]) {
    const attempts: string[] = [];
    const runner: WebFetchRunner = async (opts) => {
      attempts.push(opts.strategies![0]);
      return {
        url,
        ok: redirect,
        mode: 'html',
        finalUrl: redirect ? 'https://unlisted.org/' : url,
        content: 'Private content',
        strategy: 'remote',
        errors: redirect ? [] : [{ strategy: 'remote', error: 'spawn scrapling ENOENT' }],
      };
    };
    const tool = createWebFetchTool(
      runner,
      () => ({ remoteSession: { ...remoteSession, preferredDomains: ['example.com'] } }),
      async (s) => s,
      undefined,
      undefined,
      undefined,
      async () => {
        attempts.push('native');
        return {
          kind: 'document',
          format: 'text',
          url,
          finalUrl: url,
          status: 200,
          content: 'Public text',
        };
      },
    );
    const result = await tool.execute('test', { url }, undefined, undefined, ctx);
    assert.deepEqual(attempts, ['remote', 'native']);
    assert.match(result.content[0].text, /Public text/);
    assert.match(result.content[0].text, /Public content may be incomplete/);
    assert.doesNotMatch(JSON.stringify(result), /Private content/);
  }
});

it('does not contact a browser for a successful request, a 404 or JSON', async () => {
  const runner: WebFetchRunner = async () => assert.fail('unexpected Scrapling request');
  for (const mode of ['markdown', 'text', 'json'] as const) {
    const tool = createWebFetchTool(
      runner,
      () => ({ remoteSession }),
      undefined,
      undefined,
      undefined,
      undefined,
      async () =>
        mode === 'text'
          ? {
              kind: 'failure',
              terminal: true,
              status: 404,
              url,
              finalUrl: url,
              error: 'HTTP status 404',
            }
          : {
              kind: 'document',
              format: mode,
              status: 200,
              url,
              finalUrl: url,
              content: mode === 'json' ? '{}' : 'Good content',
            },
    );
    const result = await tool.execute('test', { url, mode }, undefined, undefined, ctx);
    assert.equal(result.details.fallback, undefined);
  }
});

// Integration test uses a disposable browser profile, never the configured user browser.
const chromium = process.env.WEBFETCH_TEST_CHROMIUM;
it(
  'isolates cookies, reuses a signed-in context on request and leaves the original tab intact',
  { skip: !chromium, timeout: 45000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'webfetch-cdp-'));
    const controller = new AbortController();
    let offsiteRequests = 0;
    const server = createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: 'http://localhost:' + req.socket.localPort + '/offsite' });
        res.end();
        return;
      }
      if (req.url === '/offsite') offsiteRequests++;
      if (req.url === '/seed') res.setHeader('Set-Cookie', 'fixture=known; Path=/');
      if (req.url === '/hang') {
        setTimeout(() => controller.abort(), 200);
        return;
      }
      const signedIn = req.headers.cookie?.includes('fixture=known');
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(
        `<html><body><article>Loading...</article><script>setTimeout(()=>document.querySelector('article').textContent='${signedIn ? 'Signed in article' : 'Public article'}',${signedIn ? 2500 : 300})</script></body></html>`,
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const base = `http://127.0.0.1:${addr.port}`;
    const browser = spawn(
      chromium!,
      [
        '--headless',
        '--no-first-run',
        `--user-data-dir=${dir}`,
        '--remote-debugging-port=0',
        `${base}/seed`,
      ],
      { stdio: 'ignore' },
    );
    try {
      let port = '';
      for (let i = 0; i < 100 && !port; i++) {
        await delay(100);
        port = (await readFile(join(dir, 'DevToolsActivePort'), 'utf8').catch(() => '')).split(
          '\n',
        )[0];
      }
      assert.ok(port, 'Chromium did not create a debugging port');
      const cdpUrl = `http://127.0.0.1:${port}`;
      const tabs = async () =>
        (
          (await (await fetch(`${cdpUrl}/json/list`)).json()) as Array<{
            id: string;
            type: string;
            url: string;
          }>
        )
          .filter((t) => t.type === 'page')
          .map((t) => [t.id, t.url]);
      await delay(500);
      const before = await tabs();
      assert.ok(before.some(([, u]) => u === `${base}/seed`));
      const ws = (
        (await (await fetch(`${cdpUrl}/json/version`)).json()) as { webSocketDebuggerUrl: string }
      ).webSocketDebuggerUrl;
      for (const reuseContext of [false, true]) {
        const result = await runScraplingFetch({
          cwd: ctx.cwd,
          url: `${base}/article`,
          mode: 'html',
          strategies: ['remote'],
          remoteSession: {
            cdpUrl: reuseContext ? ws : cdpUrl,
            reuseContext,
            preferredDomains: ['127.0.0.1'],
          },
        });
        assert.ok(result.ok, JSON.stringify(result.errors));
        assert.match(result.content!, reuseContext ? /Signed in article/ : /Public article/);
        assert.deepEqual(await tabs(), before);
      }
      const tool = createWebFetchTool(undefined, () => ({
        remoteSession: { cdpUrl, reuseContext: true, preferredDomains: ['127.0.0.1'] },
      }));
      const preferred = await tool.execute(
        'signed-in',
        { url: base + '/article' },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(preferred.details.strategy, 'remote');
      assert.deepEqual(preferred.details.errors, []);
      assert.match(preferred.content[0].text, /Signed in article/);
      assert.deepEqual(await tabs(), before);
      const redirected = await runScraplingFetch({
        cwd: ctx.cwd,
        url: base + '/redirect',
        mode: 'html',
        strategies: ['remote'],
        remoteSession: { cdpUrl, reuseContext: true, preferredDomains: ['127.0.0.1'] },
      });
      assert.equal(redirected.ok, false);
      assert.equal(offsiteRequests, 0);
      assert.deepEqual(await tabs(), before);
      const isolated = await runScraplingFetch({
        cwd: ctx.cwd,
        url: base + '/article',
        mode: 'html',
        strategies: ['remote'],
        remoteSession: { cdpUrl, reuseContext: true },
      });
      assert.match(isolated.content!, /Public article/);
      const progress: unknown[] = [];
      const failed = await runScraplingFetch({
        cwd: ctx.cwd,
        url: base,
        strategies: ['remote'],
        remoteSession: { cdpUrl: base.replace('http:', 'ws:') + '/secret-token' },
        onProgress: (p) => progress.push(p),
      });
      assert.equal(failed.ok, false);
      assert.doesNotMatch(JSON.stringify({ failed, progress }), /secret-token/);
      if (process.platform !== 'win32') {
        const aborted = await runScraplingFetch({
          cwd: ctx.cwd,
          url: `${base}/hang`,
          strategies: ['remote'],
          remoteSession: { cdpUrl, reuseContext: true, preferredDomains: ['127.0.0.1'] },
          signal: controller.signal,
        });
        assert.match(aborted.errors[0].error, /aborted/);
        assert.deepEqual(await tabs(), before);
      }
    } finally {
      if (browser.exitCode === null && browser.signalCode === null) {
        const done = once(browser, 'exit');
        browser.kill();
        await done;
      }
      server.close();
      server.closeAllConnections();
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  },
);
