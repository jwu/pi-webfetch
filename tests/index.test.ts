import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import webfetchExtension, {
  createWebFetchTool,
  type ImageFetcher,
  type WebFetchRunner,
} from '../extensions/index.ts';
import { MAX_IMAGE_BYTES, runImageFetch } from '../extensions/cli/image.ts';

function fakeRunner(content = '# Example\n\nFetched content'): WebFetchRunner {
  return async ({ url, mode, strategies }) => {
    const strategy = strategies?.[0] ?? 'fetcher';
    return {
      ok: true,
      url,
      finalUrl: url,
      status: 200,
      strategy,
      strategyReason: 'test strategy reason',
      mode: mode ?? 'markdown',
      content,
      contentLength: content.length,
      errors: [],
    };
  };
}

function failingRunner(): WebFetchRunner {
  return async ({ url, mode, strategies }) => ({
    ok: false,
    url,
    mode: mode ?? 'markdown',
    strategyReason: 'test strategy reason',
    errors: [{ strategy: strategies?.[0] ?? 'fetcher', error: 'HTTP status 403' }],
    stderr: 'blocked',
  });
}

function webFetchContext(projectTrusted = false) {
  return {
    cwd: process.cwd(),
    isProjectTrusted: () => projectTrusted,
  };
}

function mockTheme() {
  return {
    fg(_color: string, text: string) {
      return text;
    },
    bold(text: string) {
      return text;
    },
  };
}

function markerTheme() {
  return {
    fg(color: string, text: string) {
      return `[${color}]${text}[/${color}]`;
    },
    bold(text: string) {
      return `<b>${text}</b>`;
    },
  };
}

describe('image fetcher', () => {
  it('returns supported images as base64 content', async () => {
    const result = await runImageFetch({
      url: 'https://example.com/asset',
      fetchImpl: async () =>
        new Response(new Uint8Array([0xff, 0xd8, 0xff]), {
          status: 200,
          headers: { 'content-type': 'image/jpeg' },
        }),
    });

    assert.deepEqual(result, {
      kind: 'image',
      url: 'https://example.com/asset',
      finalUrl: 'https://example.com/asset',
      status: 200,
      mimeType: 'image/jpeg',
      data: Buffer.from([0xff, 0xd8, 0xff]).toString('base64'),
      contentLength: 3,
    });
  });

  it('does not treat non-image responses as images', async () => {
    const result = await runImageFetch({
      url: 'https://example.com/article',
      fetchImpl: async () =>
        new Response('<html></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
    });

    assert.equal(result, undefined);
  });

  it('rejects images whose declared size exceeds the download limit', async () => {
    const result = await runImageFetch({
      url: 'https://example.com/large.jpg',
      fetchImpl: async () =>
        new Response(null, {
          status: 200,
          headers: {
            'content-type': 'image/jpeg',
            'content-length': String(MAX_IMAGE_BYTES + 1),
          },
        }),
    });

    assert.deepEqual(result, {
      kind: 'too-large',
      url: 'https://example.com/large.jpg',
      finalUrl: 'https://example.com/large.jpg',
      status: 200,
      mimeType: 'image/jpeg',
      contentLength: MAX_IMAGE_BYTES + 1,
      maxBytes: MAX_IMAGE_BYTES,
    });
  });
});

describe('webfetch extension', () => {
  it('returns direct image URLs as Pi image content without invoking Scrapling', async () => {
    let imageFetcherCalled = false;
    const imageFetcher: ImageFetcher = async () => {
      imageFetcherCalled = true;
      return {
        kind: 'image',
        url: 'https://example.com/image',
        finalUrl: 'https://cdn.example.com/image.jpg',
        status: 200,
        mimeType: 'image/jpeg',
        data: 'aW1hZ2U=',
        contentLength: 5,
      };
    };

    const tool = createWebFetchTool(
      undefined,
      () => ({}),
      undefined,
      undefined,
      undefined,
      undefined,
      imageFetcher,
    );
    const result = await tool.execute(
      'call-image',
      { url: 'https://example.com/image' },
      undefined,
      undefined,
      webFetchContext(),
    );

    assert.equal(imageFetcherCalled, true);
    assert.equal(result.content.length, 2);
    assert.deepEqual(result.content[1], {
      type: 'image',
      data: 'aW1hZ2U=',
      mimeType: 'image/jpeg',
    });
    assert.match(result.content[0].text, /Image downloaded and provided as visual input/);
    const rendered = tool.renderResult(result, { expanded: false, isPartial: false }, mockTheme());
    assert.ok(rendered.render(1000).length < 10, 'the tool card must not render a second image');
    assert.deepEqual(result.details, {
      url: 'https://example.com/image',
      finalUrl: 'https://cdn.example.com/image.jpg',
      status: 200,
      strategy: 'fetch',
      strategyReason: 'Response Content-Type matched a supported image format.',
      mode: 'markdown',
      converter: 'image',
      useDefuddle: false,
      contentLength: 5,
      imageMimeType: 'image/jpeg',
      phase: 'done',
      errors: [],
    });
  });

  it('registers the webfetch tool and marks failed webfetch results as errors', () => {
    const tools: Array<ReturnType<typeof createWebFetchTool>> = [];
    const toolResultHandlers: Array<(event: { toolName: string; details?: unknown }) => unknown> =
      [];

    webfetchExtension({
      registerTool(tool: ReturnType<typeof createWebFetchTool>) {
        tools.push(tool);
      },
      on(event: string, handler: (event: { toolName: string; details?: unknown }) => unknown) {
        if (event === 'tool_result') toolResultHandlers.push(handler);
      },
    } as never);

    assert.equal(tools.length, 1);
    assert.equal(toolResultHandlers.length, 1);
    assert.deepEqual(
      toolResultHandlers[0]({ toolName: 'webfetch', details: { phase: 'failed' } }),
      {
        isError: true,
      },
    );
    assert.equal(
      toolResultHandlers[0]({ toolName: 'webfetch', details: { phase: 'done' } }),
      undefined,
    );
    assert.equal(
      toolResultHandlers[0]({ toolName: 'bash', details: { phase: 'failed' } }),
      undefined,
    );
    assert.equal(tools[0].name, 'webfetch');
    assert.equal(tools[0].label, 'Web Fetch');
    assert.match(tools[0].description, /Scrapling/);
    assert.match(tools[0].description, /gh/);
    assert.ok(tools[0].promptSnippet?.includes('Scrapling'));
    assert.ok(tools[0].promptGuidelines?.some((line) => line.includes('Full output')));
    assert.ok(tools[0].promptGuidelines?.some((line) => line.includes('json')));
  });

  it('routes GitHub URLs to gh', async () => {
    let ghCalled = false;
    let converterCalled = false;
    const ghRunner: WebFetchRunner = async ({ url, mode }) => {
      ghCalled = true;
      return {
        ok: true,
        url,
        finalUrl: url,
        status: 200,
        strategy: 'view repo',
        strategyReason: 'GitHub URL matched; fetch with gh.',
        mode: mode ?? 'markdown',
        content: '{"nameWithOwner":"jwu/pi-webfetch"}',
        contentLength: 34,
        errors: [],
      };
    };

    const tool = createWebFetchTool(
      undefined,
      () => ({}),
      async () => {
        converterCalled = true;
        return 'converted';
      },
      ghRunner,
    );
    const result = await tool.execute(
      'call-1',
      { url: 'https://github.com/jwu/pi-webfetch' },
      undefined,
      undefined,
      webFetchContext(),
    );

    assert.equal(ghCalled, true);
    assert.equal(converterCalled, false);
    assert.match(result.content[0].text, /Fetcher: view repo/);
    assert.match(result.content[0].text, /Converter: gh/);
    assert.deepEqual(result.details, {
      url: 'https://github.com/jwu/pi-webfetch',
      finalUrl: 'https://github.com/jwu/pi-webfetch',
      status: 200,
      strategy: 'view repo',
      strategyReason: 'GitHub URL matched; fetch with gh.',
      mode: 'markdown',
      scraplingMode: undefined,
      converter: 'gh',
      useDefuddle: false,
      usedCookies: undefined,
      contentLength: 34,
      fullOutputPath: undefined,
      truncation: (result.details as { truncation: unknown }).truncation,
      phase: 'done',
      errors: [],
    });
  });

  it('renders GitHub failures as failed without duplicated gh label', async () => {
    const ghRunner: WebFetchRunner = async ({ url, mode }) => ({
      ok: false,
      url,
      strategy: 'view repo',
      strategyReason: 'GitHub URL matched; fetch with gh.',
      mode: mode ?? 'markdown',
      errors: [{ strategy: 'view repo', error: 'gh auth required' }],
    });

    const tool = createWebFetchTool(undefined, () => ({}), undefined, ghRunner);
    const result = await tool.execute(
      'call-1',
      { url: 'https://github.com/jwu/pi-webfetch' },
      undefined,
      undefined,
      webFetchContext(),
    );

    const rendered = tool.renderResult(result, { expanded: false, isPartial: false }, mockTheme());
    const text = rendered
      .render(1000)
      .map((line) => line.trimEnd())
      .join('\n');

    assert.equal('isError' in result, false);
    assert.match(result.content[0].text, /GitHub CLI/);
    assert.doesNotMatch(result.content[0].text, /Scrapling \+ Defuddle/);
    assert.match(text, /^└─ failed: gh view repo/m);
    assert.doesNotMatch(text, /failed: gh gh/);
  });

  it('explains GitHub 404 failures as missing repo, ref, or path', async () => {
    const ghRunner: WebFetchRunner = async ({ url, mode }) => ({
      ok: false,
      url,
      strategy: 'api',
      strategyReason: 'GitHub blob URL matched; fetch file contents with gh api.',
      mode: mode ?? 'markdown',
      errors: [{ strategy: 'api', error: 'gh command exited with code 1' }],
      stderr: 'gh: Not Found (HTTP 404)',
    });

    const tool = createWebFetchTool(undefined, () => ({}), undefined, ghRunner);
    const result = await tool.execute(
      'call-1',
      { url: 'https://github.com/0x676e67/wreq/blob/main/CHANGELOG.md' },
      undefined,
      undefined,
      webFetchContext(),
    );

    assert.equal('isError' in result, false);
    assert.match(result.content[0].text, /owner\/repo, branch\/ref, and path exist/);
    assert.doesNotMatch(result.content[0].text, /gh auth status/);
  });

  it('routes YouTube URLs to yt-dlp and supports json mode', async () => {
    let ytDlpCalled = false;
    let converterCalled = false;
    const ytDlpRunner: WebFetchRunner = async ({ url, mode }) => {
      ytDlpCalled = true;
      return {
        ok: true,
        url,
        finalUrl: 'https://www.youtube.com/watch?v=abc123',
        strategy: 'yt-dlp',
        strategyReason: 'YouTube video URL matched; fetch metadata and transcript with yt-dlp.',
        mode: mode ?? 'markdown',
        content: JSON.stringify({
          type: 'youtube_video',
          id: 'abc123',
          title: 'Example video',
          transcript: { source: 'automatic', language: 'en', text: 'Hello world' },
        }),
        contentLength: 118,
        errors: [],
      };
    };

    const tool = createWebFetchTool(
      undefined,
      () => ({ useDefuddle: true }),
      async () => {
        converterCalled = true;
        return 'converted';
      },
      undefined,
      undefined,
      ytDlpRunner,
    );
    const result = await tool.execute(
      'call-1',
      { url: 'https://www.youtube.com/watch?v=abc123', mode: 'json' },
      undefined,
      undefined,
      webFetchContext(),
    );

    assert.equal(ytDlpCalled, true);
    assert.equal(converterCalled, false);
    assert.match(result.content[0].text, /^\{/);
    assert.match(result.content[0].text, /"type":"youtube_video"/);
    assert.deepEqual(result.details, {
      url: 'https://www.youtube.com/watch?v=abc123',
      finalUrl: 'https://www.youtube.com/watch?v=abc123',
      status: undefined,
      strategy: 'yt-dlp',
      strategyReason: 'YouTube video URL matched; fetch metadata and transcript with yt-dlp.',
      mode: 'json',
      scraplingMode: undefined,
      converter: 'yt-dlp',
      useDefuddle: false,
      usedCookies: undefined,
      contentLength: 118,
      fullOutputPath: undefined,
      truncation: (result.details as { truncation: unknown }).truncation,
      phase: 'done',
      errors: [],
    });
  });

  it('routes Bilibili video URLs to yt-dlp', async () => {
    const ytDlpRunner: WebFetchRunner = async ({ url, mode }) => {
      return {
        ok: true,
        url,
        finalUrl: url,
        strategy: 'yt-dlp',
        strategyReason: 'Bilibili video URL matched; fetch metadata and transcript with yt-dlp.',
        mode: mode ?? 'markdown',
        content: JSON.stringify({ type: 'bilibili_video', id: 'BV1JiYezaEGE' }),
        contentLength: 55,
        errors: [],
      };
    };

    const tool = createWebFetchTool(
      undefined,
      () => ({}),
      undefined,
      undefined,
      undefined,
      ytDlpRunner,
    );
    const result = await tool.execute(
      'call-bili',
      { url: 'https://www.bilibili.com/video/BV1JiYezaEGE/', mode: 'json' },
      undefined,
      undefined,
      webFetchContext(),
    );

    assert.match(result.content[0].text, /"type":"bilibili_video"/);
  });

  it('renders YouTube dependency failures with a yt-dlp install hint', async () => {
    const ytDlpRunner: WebFetchRunner = async ({ url, mode }) => ({
      ok: false,
      url,
      strategy: 'yt-dlp',
      strategyReason: 'YouTube video URL matched; fetch metadata and transcript with yt-dlp.',
      mode: mode ?? 'markdown',
      errors: [{ strategy: 'yt-dlp', error: 'spawn yt-dlp ENOENT' }],
    });

    const tool = createWebFetchTool(
      undefined,
      () => ({}),
      undefined,
      undefined,
      undefined,
      ytDlpRunner,
    );
    const result = await tool.execute(
      'call-1',
      { url: 'https://youtu.be/abc123' },
      undefined,
      undefined,
      webFetchContext(),
    );

    assert.equal('isError' in result, false);
    assert.match(result.content[0].text, /yt-dlp is installed/);
    assert.match(result.content[0].text, /spawn yt-dlp ENOENT/);
    assert.doesNotMatch(result.content[0].text, /Scrapling \+ Defuddle/);
  });

  it('returns a clear error for json mode on Scrapling routes', async () => {
    const tool = createWebFetchTool(
      undefined,
      () => ({}),
      undefined,
      undefined,
      undefined,
      undefined,
      async ({ url }) => ({
        kind: 'failure',
        url,
        finalUrl: url,
        status: 200,
        terminal: true,
        error: 'Expected a JSON response, received text/html.',
      }),
    );
    const result = await tool.execute(
      'call-1',
      { url: 'https://example.com', mode: 'json' },
      undefined,
      undefined,
      webFetchContext(),
    );

    assert.equal('isError' in result, false);
    assert.match(result.content[0].text, /Expected a JSON response/);
  });

  it('returns fetched Scrapling content from the runner', async () => {
    const tool = createWebFetchTool(fakeRunner());
    const result = await tool.execute(
      'call-1',
      { url: 'https://example.com', mode: 'markdown' },
      undefined,
      undefined,
      webFetchContext(),
    );

    assert.equal(result.content[0].type, 'text');
    assert.match(result.content[0].text, /Fetcher: fetcher/);
    assert.match(result.content[0].text, /Converter: scrapling/);
    assert.match(result.content[0].text, /# Example/);
    const details = result.details as unknown as Record<string, unknown>;
    assert.equal((details.truncation as { truncated: boolean }).truncated, false);
    delete details.truncation;
    assert.deepEqual(details, {
      url: 'https://example.com',
      finalUrl: 'https://example.com',
      status: 200,
      strategy: 'fetcher',
      strategyReason: 'test strategy reason',
      mode: 'markdown',
      scraplingMode: 'markdown',
      converter: 'scrapling',
      useDefuddle: false,
      usedCookies: undefined,
      contentLength: '# Example\n\nFetched content'.length,
      fullOutputPath: undefined,
      phase: 'done',
      errors: [],
    });
  });

  it('uses Scrapling HTML plus Defuddle for markdown when enabled in settings', async () => {
    let runnerMode: string | undefined;
    const runner: WebFetchRunner = async ({ url, mode }) => {
      runnerMode = mode;
      return {
        ok: true,
        url,
        finalUrl: url,
        status: 200,
        strategy: 'fetcher',
        strategyReason: 'test strategy reason',
        mode: mode ?? 'markdown',
        content: '<article><h1>Example</h1><p>Fetched content</p></article>',
        contentLength: 57,
        errors: [],
      };
    };

    const tool = createWebFetchTool(
      runner,
      () => ({ useDefuddle: true }),
      async (html, url) => {
        assert.match(html, /<article>/);
        assert.equal(url, 'https://example.com');
        return '# Example\n\nFetched content';
      },
    );

    const result = await tool.execute(
      'call-1',
      { url: 'https://example.com', mode: 'markdown' },
      undefined,
      undefined,
      webFetchContext(),
    );

    assert.equal(runnerMode, 'html');
    assert.match(result.content[0].text, /Scrapling-Mode: html/);
    assert.match(result.content[0].text, /Converter: defuddle/);
    assert.match(result.content[0].text, /# Example/);
    const details = result.details as unknown as Record<string, unknown>;
    assert.equal((details.truncation as { truncated: boolean }).truncated, false);
    delete details.truncation;
    assert.deepEqual(details, {
      url: 'https://example.com',
      finalUrl: 'https://example.com',
      status: 200,
      strategy: 'fetcher',
      strategyReason: 'test strategy reason',
      mode: 'markdown',
      scraplingMode: 'html',
      converter: 'defuddle',
      useDefuddle: true,
      usedCookies: undefined,
      contentLength: '# Example\n\nFetched content'.length,
      fullOutputPath: undefined,
      phase: 'done',
      errors: [],
    });
  });

  it('does not use Defuddle for explicit html mode even when enabled', async () => {
    let converterCalled = false;
    let runnerMode: string | undefined;
    const runner: WebFetchRunner = async ({ url, mode }) => {
      runnerMode = mode;
      return {
        ok: true,
        url,
        finalUrl: url,
        status: 200,
        strategy: 'fetcher',
        strategyReason: 'test strategy reason',
        mode: mode ?? 'markdown',
        content: '<main>HTML</main>',
        contentLength: 17,
        errors: [],
      };
    };

    const tool = createWebFetchTool(
      runner,
      () => ({ useDefuddle: true }),
      async () => {
        converterCalled = true;
        return 'converted';
      },
    );

    const result = await tool.execute(
      'call-1',
      { url: 'https://example.com', mode: 'html' },
      undefined,
      undefined,
      webFetchContext(),
    );

    assert.equal(runnerMode, 'html');
    assert.equal(converterCalled, false);
    assert.match(result.content[0].text, /Converter: scrapling/);
    assert.match(result.content[0].text, /<main>HTML<\/main>/);
  });

  it('tries the next strategy when Defuddle conversion fails for one strategy', async () => {
    const calls: string[] = [];
    const runner: WebFetchRunner = async ({ url, mode, strategies }) => {
      const strategy = strategies?.[0] ?? 'fetcher';
      calls.push(strategy);
      const content = `<article>${strategy}</article>`;
      return {
        ok: true,
        url,
        finalUrl: url,
        status: 200,
        strategy,
        strategyReason: 'test strategy reason',
        mode: mode ?? 'markdown',
        content,
        contentLength: content.length,
        errors: [],
      };
    };

    const tool = createWebFetchTool(
      runner,
      () => ({ useDefuddle: true }),
      async (html) => {
        if (html.includes('fetcher')) throw new Error('empty markdown');
        return '# Dynamic content';
      },
    );

    const result = await tool.execute(
      'call-1',
      { url: 'https://example.com' },
      undefined,
      undefined,
      webFetchContext(),
    );

    assert.deepEqual(calls, ['fetcher', 'stealthy']);
    assert.match(result.content[0].text, /Fetcher: stealthy/);
    assert.match(result.content[0].text, /# Dynamic content/);
    const details = result.details as unknown as Record<string, unknown>;
    assert.equal((details.truncation as { truncated: boolean }).truncated, false);
    delete details.truncation;
    assert.deepEqual(details, {
      url: 'https://example.com',
      finalUrl: 'https://example.com',
      status: 200,
      strategy: 'stealthy',
      strategyReason: 'test strategy reason',
      mode: 'markdown',
      scraplingMode: 'html',
      converter: 'defuddle',
      useDefuddle: true,
      usedCookies: undefined,
      contentLength: '# Dynamic content'.length,
      fullOutputPath: undefined,
      phase: 'done',
      errors: [{ strategy: 'fetcher', error: 'defuddle: empty markdown' }],
    });
  });

  it('tries the next strategy when quality judge rejects content', async () => {
    const calls: string[] = [];
    const runner: WebFetchRunner = async ({ url, mode, strategies }) => {
      const strategy = strategies?.[0] ?? 'fetcher';
      calls.push(strategy);
      const content = `<article>${strategy}</article>`;
      return {
        ok: true,
        url,
        finalUrl: url,
        status: 200,
        strategy,
        strategyReason: 'test strategy reason',
        mode: mode ?? 'markdown',
        content,
        contentLength: content.length,
        errors: [],
      };
    };

    const tool = createWebFetchTool(
      runner,
      () => ({ useDefuddle: true, qualityJudge: true }),
      async (html) => (html.includes('fetcher') ? 'footer only' : '# Useful dynamic content'),
      undefined,
      async ({ content }) => ({
        usable: content.includes('Useful dynamic content'),
        reason: content.includes('Useful dynamic content') ? 'usable' : 'footer only',
      }),
    );

    const result = await tool.execute(
      'call-1',
      { url: 'https://example.com' },
      undefined,
      undefined,
      webFetchContext(),
    );

    assert.deepEqual(calls, ['fetcher', 'stealthy']);
    assert.match(result.content[0].text, /Fetcher: stealthy/);
    assert.match(result.content[0].text, /# Useful dynamic content/);
    assert.deepEqual((result.details as { errors: unknown }).errors, [
      { strategy: 'fetcher', error: 'quality-judge: footer only' },
    ]);
  });

  it('uses the 0.84 model runtime for quality judging and reports nested usage', async () => {
    const usage = {
      input: 12,
      output: 4,
      cacheRead: 2,
      cacheWrite: 1,
      totalTokens: 19,
      cost: {
        input: 0.01,
        output: 0.02,
        cacheRead: 0.001,
        cacheWrite: 0.002,
        total: 0.033,
      },
    };
    const model = {
      id: 'judge-model',
      provider: 'test-provider',
      api: 'openai-responses',
      reasoning: true,
    };
    let includeProjectSettings: boolean | undefined;
    let completeCalls = 0;
    const modelRegistry = {
      async complete(selectedModel: unknown, context: unknown, options: unknown) {
        completeCalls += 1;
        assert.equal(selectedModel, model);
        assert.match(JSON.stringify(context), /Fetched Markdown sample/);
        const signal = (options as { signal: AbortSignal }).signal;
        assert.ok(signal instanceof AbortSignal);
        assert.deepEqual(options, {
          signal,
          maxTokens: 200,
          cacheRetention: 'none',
          reasoningEffort: 'high',
        });
        return {
          role: 'assistant',
          content: [{ type: 'text', text: '{"usable":true,"reason":"article content"}' }],
          api: 'openai-responses',
          provider: 'test-provider',
          model: 'judge-model',
          usage,
          stopReason: 'stop',
          timestamp: Date.now(),
        };
      },
    };

    const tool = createWebFetchTool(
      fakeRunner('<article>Useful content</article>'),
      (_cwd, includeProject) => {
        includeProjectSettings = includeProject;
        return {
          useDefuddle: true,
          qualityJudge: true,
          qualityJudgeThinkLevel: 'high',
        };
      },
      async () => '# Useful content',
    );

    const result = await tool.execute(
      'call-quality-judge',
      { url: 'https://example.com' },
      undefined,
      undefined,
      {
        cwd: process.cwd(),
        model: model as never,
        modelRegistry: modelRegistry as never,
        isProjectTrusted: () => true,
      },
    );

    assert.equal(includeProjectSettings, true);
    assert.equal(completeCalls, 1);
    assert.ok('usage' in result);
    assert.deepEqual(result.usage, usage);
    assert.match(result.content[0].text, /# Useful content/);
  });

  it('maps quality judge thinking options to provider-native 0.84 fields', async () => {
    const usage = {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    const calls: Array<{ model: { api: string }; options: Record<string, unknown> }> = [];
    const modelRegistry = {
      async complete(model: { api: string }, _context: unknown, options: Record<string, unknown>) {
        calls.push({ model, options });
        return {
          content: [{ type: 'text', text: '{"usable":true,"reason":"usable"}' }],
          usage,
          stopReason: 'stop',
        };
      },
    };

    for (const { model, thinkLevel } of [
      {
        model: {
          id: 'gemini-3-flash',
          provider: 'google',
          api: 'google-generative-ai',
          reasoning: true,
        },
        thinkLevel: 'medium',
      },
      {
        model: {
          id: 'claude-sonnet',
          provider: 'anthropic',
          api: 'anthropic-messages',
          reasoning: true,
        },
        thinkLevel: 'off',
      },
    ] as const) {
      const tool = createWebFetchTool(
        fakeRunner('<article>Useful content</article>'),
        () => ({ useDefuddle: true, qualityJudge: true, qualityJudgeThinkLevel: thinkLevel }),
        async () => '# Useful content',
      );
      await tool.execute(
        'call-quality-judge',
        { url: 'https://example.com' },
        undefined,
        undefined,
        {
          ...webFetchContext(),
          model: model as never,
          modelRegistry: modelRegistry as never,
        },
      );
    }

    assert.ok(calls[0].options.signal instanceof AbortSignal);
    assert.deepEqual(calls[0]?.options, {
      signal: calls[0].options.signal,
      maxTokens: 200,
      cacheRetention: 'none',
      thinking: { enabled: true, level: 'MEDIUM' },
    });
    assert.ok(calls[1].options.signal instanceof AbortSignal);
    assert.deepEqual(calls[1]?.options, {
      signal: calls[1].options.signal,
      maxTokens: 200,
      cacheRetention: 'none',
      thinkingEnabled: false,
    });
  });

  it('returns an error result when Defuddle conversion fails for every strategy', async () => {
    const tool = createWebFetchTool(
      fakeRunner('<article>HTML</article>'),
      () => ({ useDefuddle: true }),
      async () => {
        throw new Error('defuddle exploded');
      },
    );

    const result = await tool.execute(
      'call-1',
      { url: 'https://example.com' },
      undefined,
      undefined,
      webFetchContext(),
    );

    assert.equal('isError' in result, false);
    assert.match(result.content[0].text, /Web fetch failed/);
    assert.match(result.content[0].text, /defuddle exploded/);
    assert.deepEqual(result.details, {
      url: 'https://example.com',
      finalUrl: 'https://example.com',
      status: 200,
      strategy: 'stealthy',
      strategyReason: 'test strategy reason',
      mode: 'markdown',
      scraplingMode: 'html',
      converter: 'defuddle',
      useDefuddle: true,
      contentLength: '<article>HTML</article>'.length,
      phase: 'failed',
      currentStrategy: 'stealthy',
      fallback: {
        recommended: true,
        provider: 'browser-mcp',
        reason: 'exhausted-strategies',
        url: 'https://example.com',
      },
      errors: [
        { strategy: 'fetcher', error: 'defuddle: defuddle exploded' },
        { strategy: 'stealthy', error: 'defuddle: defuddle exploded' },
      ],
    });
  });

  it('streams progress updates while Scrapling is running', async () => {
    const updates: unknown[] = [];
    const runner: WebFetchRunner = async ({ url, mode, onProgress }) => {
      onProgress?.({ phase: 'trying', strategy: 'fetcher', message: 'trying fetcher' });
      onProgress?.({
        phase: 'failed',
        strategy: 'fetcher',
        message: 'fetcher failed: HTTP status 403',
        errors: [{ strategy: 'fetcher', error: 'HTTP status 403' }],
      });
      return {
        ok: true,
        url,
        finalUrl: url,
        status: 200,
        strategy: 'stealthy',
        strategyReason: 'test strategy reason',
        mode: mode ?? 'markdown',
        content: 'content',
        contentLength: 7,
        errors: [{ strategy: 'fetcher', error: 'HTTP status 403' }],
      };
    };

    const tool = createWebFetchTool(runner);
    await tool.execute(
      'call-1',
      { url: 'https://example.com' },
      undefined,
      (update: unknown) => updates.push(update),
      webFetchContext(),
    );

    assert.ok(updates.length >= 3);
    assert.deepEqual(
      updates.map((update) => (update as { details: { phase: string } }).details.phase),
      ['starting', 'trying', 'failed'],
    );
  });

  it('renders partial progress as tree status lines', async () => {
    const tool = createWebFetchTool(fakeRunner());
    const theme = markerTheme();
    const partial = {
      content: [{ type: 'text', text: 'webfetch https://example.com\ntrying fetcher' }],
      details: {
        url: 'https://example.com',
        mode: 'markdown',
        scraplingMode: 'markdown',
        converter: 'scrapling',
        useDefuddle: false,
        phase: 'trying',
        currentStrategy: 'fetcher',
        message: 'trying fetcher',
        errors: [],
      },
    };

    const rendered = tool.renderResult(partial, { expanded: false, isPartial: true }, theme);
    const text = rendered
      .render(1000)
      .map((line) => line.trimEnd())
      .join('\n');

    assert.match(
      text,
      /^\[dim\]└─ \[\/dim\]\[accent\]trying\[\/accent\]: \[customMessageLabel\]scrapling\[\/customMessageLabel\]\[dim\] fetcher\[\/dim\]\[dim\] — trying fetcher\[\/dim\]/,
    );
  });

  it('renders body output with toolOutput color rather than markdown highlighting', async () => {
    const tool = createWebFetchTool(fakeRunner('# Heading\n\n**bold**'));
    const theme = markerTheme();
    const result = await tool.execute(
      'call-1',
      { url: 'https://example.com' },
      undefined,
      undefined,
      webFetchContext(),
    );

    const collapsed = tool.renderResult(result, { expanded: false, isPartial: false }, theme);
    const text = collapsed
      .render(1000)
      .map((line) => line.trimEnd())
      .join('\n');

    assert.match(text, /\[toolOutput\]# Heading\[\/toolOutput\]/);
    assert.match(text, /\[toolOutput\]\*\*bold\*\*\[\/toolOutput\]/);
  });

  it('colors only visible lines and counts trailing blank lines in a collapsed preview', async () => {
    const body = Array.from({ length: 999 }, (_, i) => `行 ${i + 1}`).join('\n') + '\n';
    const tool = createWebFetchTool(fakeRunner(body));
    const result = await tool.execute(
      'call-1',
      { url: 'https://example.com' },
      undefined,
      undefined,
      webFetchContext(),
    );
    const colored: string[] = [];
    const theme = {
      ...mockTheme(),
      fg(color: string, text: string) {
        if (color === 'toolOutput') colored.push(text);
        return text;
      },
    };
    const render = (expanded: boolean) => {
      colored.length = 0;
      return tool
        .renderResult(result, { expanded, isPartial: false }, theme)
        .render(120)
        .join('\n');
    };
    const collapsed = render(false);
    assert.deepEqual(colored, body.split('\n').slice(0, 20));
    assert.match(collapsed, /980 more lines/);
    const expanded = render(true);
    assert.match(expanded, /URL: https:\/\/example.com/);
    assert.match(expanded, /行 999/);
    assert.deepEqual(colored.slice(-1000), body.split('\n'));
    assert.equal(render(false), collapsed);
  });

  it('renders compact call and expandable result output', async () => {
    const longOutput = Array.from({ length: 80 }, (_, index) => `line ${index + 1}`).join('\n');
    const tool = createWebFetchTool(fakeRunner(longOutput));
    const theme = mockTheme();

    const call = tool.renderCall({ url: 'https://example.com', mode: 'markdown' }, theme);
    assert.match(call.render(120).join('\n'), /webfetch https:\/\/example\.com/);

    const result = await tool.execute(
      'call-1',
      { url: 'https://example.com' },
      undefined,
      undefined,
      webFetchContext(),
    );

    const collapsed = tool.renderResult(result, { expanded: false, isPartial: false }, theme);
    const collapsedText = collapsed
      .render(1000)
      .map((line) => line.trimEnd())
      .join('\n');
    assert.match(collapsedText, /^└─ done fetcher \| markdown via scrapling \| \d+B/m);
    assert.match(collapsedText, /\n\nline 1/);
    assert.match(collapsedText, /line 20/);
    assert.doesNotMatch(collapsedText, /line 21/);
    assert.doesNotMatch(collapsedText, /├─ line 1/);
    assert.match(collapsedText, /\.\.\. \(60 more lines, ctrl\+o to expand\)/);

    const expanded = tool.renderResult(result, { expanded: true, isPartial: false }, theme);
    const expandedText = expanded
      .render(1000)
      .map((line) => line.trimEnd())
      .join('\n');
    assert.match(expandedText, /^└─ done fetcher \| markdown via scrapling \| \d+B/m);
    assert.match(expandedText, /\n\nURL: https:\/\/example\.com/);
    assert.match(expandedText, /line 80/);
  });

  it('returns an error result when Scrapling fails', async () => {
    const tool = createWebFetchTool(failingRunner());
    const result = await tool.execute(
      'call-1',
      { url: 'https://example.com' },
      undefined,
      undefined,
      webFetchContext(),
    );

    assert.equal('isError' in result, false);
    assert.match(result.content[0].text, /Web fetch failed/);
    assert.match(result.content[0].text, /HTTP status 403/);
    assert.match(result.content[0].text, /Chrome DevTools MCP/);
    assert.match(result.content[0].text, /codemode/);
    assert.deepEqual(result.details, {
      url: 'https://example.com',
      finalUrl: undefined,
      status: undefined,
      strategy: undefined,
      strategyReason: 'test strategy reason',
      mode: 'markdown',
      scraplingMode: 'markdown',
      converter: 'scrapling',
      useDefuddle: false,
      contentLength: undefined,
      phase: 'failed',
      fallback: {
        recommended: true,
        provider: 'browser-mcp',
        reason: 'exhausted-strategies',
        url: 'https://example.com',
      },
      errors: [
        { strategy: 'fetcher', error: 'HTTP status 403' },
        { strategy: 'stealthy', error: 'HTTP status 403' },
      ],
    });
  });
});
