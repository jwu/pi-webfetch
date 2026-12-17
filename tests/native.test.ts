import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { it } from 'node:test';
import { createWebFetchTool, type WebFetchRunner } from '../extensions/index.ts';
import { runNativeFetch, type NativeFetcher } from '../extensions/native.ts';
import type { ExtractionMode } from '../extensions/types.ts';

const ctx = { cwd: process.cwd(), isProjectTrusted: () => false };
const url = 'https://example.org/page';
const article =
  '<html><body><nav>skip this</nav><main><p>One request for this document.</p><script>bad()</script></main></body></html>';
const unexpected: WebFetchRunner = async () => {
  throw Error('unexpected Scrapling request');
};
function execute(
  native: NativeFetcher,
  mode: ExtractionMode = 'markdown',
  runner = unexpected,
  signal?: AbortSignal,
  target = url,
) {
  return createWebFetchTool(
    runner,
    () => ({}),
    undefined,
    undefined,
    undefined,
    undefined,
    native,
  ).execute('test', { url: target, mode }, signal, undefined, ctx);
}
function fixture(
  body: string | Uint8Array<ArrayBuffer>,
  type: string,
  status = 200,
): NativeFetcher {
  return (options) =>
    runNativeFetch({
      ...options,
      fetchImpl: async () => new Response(body, { status, headers: { 'Content-Type': type } }),
    });
}

it('requests Markdown and converts the first HTML response in one GET', async () => {
  const calls: string[] = [];
  const server = createServer((req, res) => {
    calls.push(`${req.method} ${req.headers.accept}`);
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(article);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const result = await createWebFetchTool(undefined, () => ({})).execute(
      'test',
      { url: `http://127.0.0.1:${addr.port}/` },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(calls.length, 1);
    assert.match(calls[0], /^GET text\/markdown/);
    assert.equal(result.details.converter, 'defuddle');
    assert.equal(result.details.strategy, 'fetch');
    assert.match(result.content[0].text, /One request/);
    assert.doesNotMatch(result.content[0].text, /skip this|bad\(/);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

it('handles cleaned HTML and text without a second request', async () => {
  for (const mode of ['html', 'text'] as const) {
    const result = await execute(fixture(article, 'text/html'), mode);
    assert.match(result.content[0].text, /One request/);
    assert.doesNotMatch(result.content[0].text, /skip this|bad\(/);
    assert.equal(result.content[0].text.includes('<p>'), mode === 'html');
  }
});

it('passes through short Markdown, encoded plain text and image responses', async () => {
  const md = await execute(fixture('# OK', 'text/markdown; charset=utf-8'));
  assert.equal(md.details.converter, 'native');
  assert.match(md.content[0].text, /# OK$/);
  const text = await execute(
    fixture(new Uint8Array([99, 97, 102, 233]), 'text/plain;charset=windows-1252'),
  );
  assert.match(text.content[0].text, /café$/);
  const image = await execute(fixture('img', 'image/png'));
  assert.equal(image.content[1]?.type, 'image');
});

it('validates JSON and stops on type mismatch, invalid JSON or 404', async () => {
  const json = await execute(fixture('{"ok":true}', 'application/problem+json'), 'json');
  assert.deepEqual(JSON.parse(json.content[0].text), { ok: true });
  for (const native of [fixture(article, 'text/html'), fixture('{', 'application/json')]) {
    const result = await execute(native, 'json');
    assert.equal(result.details.phase, 'failed');
    assert.match(result.content[0].text, /JSON/);
  }
  const missing = await execute(fixture('missing', 'text/plain', 404));
  assert.equal(missing.details.status, 404);
  assert.equal(missing.details.fallback, undefined);
  assert.doesNotMatch(missing.content[0].text, /Chrome DevTools/);
  assert.equal(missing.details.phase, 'failed');
});

it('rejects challenge pages and retries each strategy once', async () => {
  const calls: string[] = [];
  const runner: WebFetchRunner = async ({ url, strategies }) => {
    const strategy = strategies![0];
    calls.push(strategy);
    return {
      ok: true,
      mode: 'html',
      url,
      strategy,
      content: strategy === 'fetcher' ? 'Just a moment...' : 'Real content',
      errors: [],
    };
  };
  const result = await createWebFetchTool(
    runner,
    () => ({}),
    async (s) => s,
    undefined,
    undefined,
    undefined,
    fixture('Please enable JavaScript to run this app.', 'text/html'),
  ).execute('test', { url }, undefined, undefined, ctx);
  assert.deepEqual(calls, ['fetcher', 'stealthy']);
  assert.equal(result.details.errors.length, 2);
  assert.match(result.content[0].text, /Real content/);
});

it('recommends browser MCP after unusable results, including HTTP 200 responses', async () => {
  for (const body of [
    'Loading...',
    'Please sign in to continue',
    '[Login](https://example.org/login)',
    '[Home](/) | [About](/about) | [Contact](/contact)',
    '正在加载…',
  ]) {
    const runner: WebFetchRunner = async ({ url, strategies }) => ({
      url,
      mode: 'html',
      status: 200,
      ok: true,
      strategy: strategies?.[0],
      content: body,
      errors: [],
    });
    const result = await createWebFetchTool(
      runner,
      () => ({}),
      async (html) => html,
      undefined,
      undefined,
      undefined,
      fixture(body, 'text/html'),
    ).execute('test', { url }, undefined, undefined, ctx);
    assert.equal(result.details.phase, 'failed');
    assert.equal(result.details.errors.length, 3);
    assert.equal(result.details.fallback?.url, url);
    assert.match(result.content[0].text, /take_snapshot/);
  }
  const ok = await execute(fixture('Loading data in JavaScript is easy.', 'text/markdown'));
  assert.equal(ok.details.phase, 'done');
});

it('distinguishes missing Scrapling from a missing page', async () => {
  for (const error of ['spawn scrapling ENOENT', 'HTTP status 410']) {
    const runner: WebFetchRunner = async ({ url }) => ({
      url,
      mode: 'html',
      ok: false,
      errors: [{ strategy: 'fetcher', error }],
    });
    const result = await execute(fixture('blocked', 'text/html', 403), 'markdown', runner);
    assert.equal(!!result.details.fallback, error.includes('ENOENT'));
  }
});

it('skips native GET on browser-only sites and stops at cancellation', async () => {
  const controller = new AbortController();
  let runs = 0;
  const runner: WebFetchRunner = async ({ url, strategies }) => {
    runs++;
    assert.deepEqual(strategies, ['stealthy']);
    return { url, ok: true, mode: 'html', content: article, errors: [] };
  };
  await execute(
    async () => {
      assert.fail('unexpected GET');
    },
    'text',
    runner,
    undefined,
    'https://x.com/demo',
  );
  assert.equal(runs, 1);
  await assert.rejects(
    execute(
      async () => {
        controller.abort();
        return undefined;
      },
      'markdown',
      unexpected,
      controller.signal,
    ),
    { name: 'AbortError' },
  );
  const cancel = new AbortController();
  await assert.rejects(
    execute(
      fixture('forbidden', 'text/plain', 403),
      'markdown',
      async ({ url }) => {
        runs++;
        cancel.abort();
        return { url, ok: false, mode: 'html', errors: [] };
      },
      cancel.signal,
    ),
    { name: 'AbortError' },
  );
  assert.equal(runs, 2);
});
