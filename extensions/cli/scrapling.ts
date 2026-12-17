import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { isPreferredDomain, normalizeDomains, SITE_STRATEGY_MAPPINGS } from '../sites.js';
import { normalizeMode, normalizeUrl, runProcess } from '../shared.js';
import type {
  FetchStrategy,
  ScraplingError,
  ScraplingFetchOptions,
  ScraplingFetchResult,
  SiteStrategyMapping,
  WebFetchProgress,
} from '../types.js';

export const SCRAPLING_COMMAND_TIMEOUT_MS: Record<FetchStrategy, number> = {
  fetcher: 15_000,
  stealthy: 30_000,
  remote: 20_000,
};
export const DEFAULT_STRATEGIES: FetchStrategy[] = ['fetcher', 'stealthy'];

const DEFAULT_STRATEGY_REASON =
  'No site-specific mapping matched; try Fetcher, then StealthyFetcher until content is extracted.';

export function siteStrategyMappingForUrl(url: string): SiteStrategyMapping | undefined {
  const hostname = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  return SITE_STRATEGY_MAPPINGS.find(({ domains }) =>
    domains.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`)),
  );
}

export function strategiesForUrl(url: string): FetchStrategy[] {
  return siteStrategyMappingForUrl(url)?.strategies ?? DEFAULT_STRATEGIES;
}

export function strategyReasonForUrl(url: string): string {
  return siteStrategyMappingForUrl(url)?.reason ?? DEFAULT_STRATEGY_REASON;
}

export function buildScraplingShellCode(): string {
  return String.raw`
import json
import os
from scrapling.fetchers import Fetcher, StealthyFetcher
from scrapling.core.shell import Convertor

url = os.environ['PI_WEBFETCH_URL']
mode = os.environ.get('PI_WEBFETCH_MODE', 'markdown')
strategies = json.loads(os.environ.get('PI_WEBFETCH_STRATEGIES', '["fetcher", "stealthy"]'))
outfile = os.environ['PI_WEBFETCH_OUTPUT']
progress_prefix = '__PI_WEBFETCH_PROGRESS__'


def emit_progress(payload):
    print(progress_prefix + json.dumps(payload, ensure_ascii=True), flush=True)


def extract(page, extraction_mode):
    return ''.join(Convertor._extract_content(page, extraction_type=extraction_mode, main_content_only=True))


def get_status(page):
    status = getattr(page, 'status', None)
    try:
        return int(status) if status is not None else None
    except Exception:
        return status


def get_url(page):
    return getattr(page, 'url', None) or url


async def fetch_remote():
    import asyncio
    import signal
    from scrapling.fetchers import AsyncRemoteSession

    reuse = os.environ.get('PI_WEBFETCH_REUSE_CONTEXT') == '1'
    domains = json.loads(os.environ['PI_WEBFETCH_DOMAINS'])

    async def restrict_navigation(tab):
        # CDP pauses every document hop, including HTTP redirects. Playwright's
        # page.route only sees the first request in a redirect chain.
        from urllib.parse import urlsplit
        from ipaddress import ip_address

        def allowed(target):
            parsed = urlsplit(target)
            host = (parsed.hostname or '').removesuffix('.')
            if parsed.scheme not in ('http', 'https'):
                return False
            for domain in domains:
                if host == domain:
                    return True
                try:
                    ip_address(domain)
                except ValueError:
                    if host.endswith('.' + domain):
                        return True
            return False

        try:
            client = await tab.context.new_cdp_session(tab)
            async def guard(event):
                request = {'requestId': event['requestId']}
                if allowed(event['request']['url']):
                    await client.send('Fetch.continueRequest', request)
                else:
                    await client.send('Fetch.failRequest', dict(request, errorReason='BlockedByClient'))

            client.on('Fetch.requestPaused', guard)
            await client.send('Fetch.enable', {'patterns': [{'resourceType': 'Document'}]})
        except Exception:
            # Scrapling logs page_setup errors and otherwise continues navigating.
            await tab.close()
            raise

    async def wait_for_content(tab):
        # Long-lived network connections need not block a rendered article.
        await tab.wait_for_function(
            r"""() => {
                const text = document.body?.innerText.trim();
                return !!text && !/^(loading( (page|content|data))?|please wait|正在加载|加载中|请稍候)[.。…\s]*$/i.test(text);
            }""",
            timeout=5000,
        )

    # Cancellation unwinds the context manager and closes only the session's pages.
    if os.name == 'posix':
        asyncio.get_running_loop().add_signal_handler(signal.SIGTERM, asyncio.current_task().cancel)
    async with AsyncRemoteSession(
        cdp_url=os.environ.pop('PI_WEBFETCH_CDP_URL'),
        new_context=not reuse,
        retries=1,
        timeout=12000,
    ) as session:
        return await session.fetch(
            url, network_idle=False, page_action=wait_for_content, wait=500,
            page_setup=restrict_navigation if reuse else None,
        )


def fetch_with_strategy(strategy):
    if strategy == 'fetcher':
        return Fetcher.get(url)
    if strategy == 'stealthy':
        return StealthyFetcher.fetch(url, network_idle=True, wait=3000)
    if strategy == 'remote':
        import asyncio
        try:
            return asyncio.run(fetch_remote())
        except ImportError:
            raise RuntimeError('RemoteSession requires a compatible Scrapling installation (tested with 0.5.4).') from None
        except Exception as exc:
            # Browser driver errors can include the complete authenticated CDP URL.
            raise RuntimeError(f'RemoteSession failed ({type(exc).__name__}). Check the CDP endpoint and browser availability.') from None
    raise RuntimeError(f'Unknown strategy: {strategy}')


def write_result(payload):
    with open(outfile, 'w', encoding='utf-8') as f:
        json.dump(payload, f, ensure_ascii=False)


errors = []
emit_progress({
    'phase': 'starting',
    'message': 'starting scrapling shell',
})

for strategy in strategies:
    try:
        emit_progress({
            'phase': 'trying',
            'strategy': strategy,
            'message': f'trying {strategy}',
            'errors': errors,
        })
        page = fetch_with_strategy(strategy)
        status = get_status(page)
        if isinstance(status, int) and status >= 400:
            raise RuntimeError(f'HTTP status {status}')

        emit_progress({
            'phase': 'extracting',
            'strategy': strategy,
            'message': f'extracting {mode} with {strategy}',
            'errors': errors,
        })
        content = extract(page, mode)
        if not content or not content.strip():
            raise RuntimeError('empty extracted content')

        emit_progress({
            'phase': 'success',
            'strategy': strategy,
            'message': f'{strategy} succeeded',
            'errors': errors,
        })
        write_result({
            'ok': True,
            'url': url,
            'finalUrl': get_url(page),
            'status': status,
            'strategy': strategy,
            'mode': mode,
            'content': content,
            'contentLength': len(content),
            'errors': errors,
        })
        break
    except Exception as exc:
        errors.append({
            'strategy': strategy,
            'error': str(exc),
        })
        emit_progress({
            'phase': 'failed',
            'strategy': strategy,
            'message': f'{strategy} failed: {exc}',
            'errors': errors,
        })
else:
    write_result({
        'ok': False,
        'url': url,
        'mode': mode,
        'errors': errors,
    })
`;
}

function parseResultJson(raw: string, fallback: ScraplingFetchResult): ScraplingFetchResult {
  const parsed = JSON.parse(raw) as Partial<ScraplingFetchResult>;
  return {
    ok: Boolean(parsed.ok),
    url: typeof parsed.url === 'string' ? parsed.url : fallback.url,
    finalUrl: typeof parsed.finalUrl === 'string' ? parsed.finalUrl : undefined,
    status: parsed.status,
    strategy: parsed.strategy,
    strategyReason: fallback.strategyReason,
    mode: normalizeMode(parsed.mode),
    content: typeof parsed.content === 'string' ? parsed.content : undefined,
    contentLength: typeof parsed.contentLength === 'number' ? parsed.contentLength : undefined,
    errors: Array.isArray(parsed.errors) ? (parsed.errors as ScraplingError[]) : fallback.errors,
  };
}

async function readScraplingResult(
  outputPath: string,
  fallback: ScraplingFetchResult,
): Promise<ScraplingFetchResult> {
  try {
    return parseResultJson(await readFile(outputPath, 'utf8'), fallback);
  } catch {
    return fallback;
  }
}

function withScraplingError(
  result: ScraplingFetchResult,
  strategy: FetchStrategy,
  error: string,
): ScraplingFetchResult {
  return {
    ...result,
    ok: false,
    errors: [...result.errors, { strategy, error }],
  };
}

const PROGRESS_PREFIX = '__PI_WEBFETCH_PROGRESS__';

function parseProgressLine(line: string): WebFetchProgress | undefined {
  if (!line.startsWith(PROGRESS_PREFIX)) return undefined;
  try {
    const parsed = JSON.parse(line.slice(PROGRESS_PREFIX.length)) as Partial<WebFetchProgress>;
    if (typeof parsed.phase !== 'string' || typeof parsed.message !== 'string') return undefined;
    return {
      phase: parsed.phase as WebFetchProgress['phase'],
      strategy: parsed.strategy,
      message: parsed.message,
      errors: Array.isArray(parsed.errors) ? (parsed.errors as ScraplingError[]) : undefined,
    };
  } catch {
    return undefined;
  }
}

export async function runScraplingFetch(
  options: ScraplingFetchOptions,
): Promise<ScraplingFetchResult> {
  const url = normalizeUrl(options.url);
  const mode = normalizeMode(options.mode);
  const strategies = options.strategies?.length ? options.strategies : strategiesForUrl(url);
  const remote = strategies.includes('remote');
  const domains = normalizeDomains(options.remoteSession?.preferredDomains);
  const reuse =
    remote && options.remoteSession?.reuseContext === true && isPreferredDomain(url, domains);
  const strategyReason = remote
    ? reuse
      ? 'RemoteSession using the existing browser context.'
      : 'RemoteSession using an isolated browser context.'
    : strategyReasonForUrl(url);

  if (remote && !options.remoteSession?.cdpUrl) {
    return {
      ok: false,
      url,
      mode,
      errors: [{ strategy: 'remote', error: 'RemoteSession requires an explicit CDP endpoint.' }],
    };
  }

  if (mode === 'json') {
    return {
      ok: false,
      url,
      mode,
      strategyReason,
      errors: [{ strategy: strategies[0], error: 'json mode is only supported by yt-dlp routes.' }],
    };
  }
  options.onProgress?.({
    phase: 'starting',
    message: `starting scrapling shell (${strategies.join(' → ')})`,
  });
  const timeoutMs = strategies.reduce(
    (sum, strategy) => sum + SCRAPLING_COMMAND_TIMEOUT_MS[strategy],
    0,
  );
  const tempDir = await mkdtemp(join(tmpdir(), 'pi-webfetch-'));
  const outputPath = join(tempDir, 'scrapling-result.json');

  const fallback: ScraplingFetchResult = {
    ok: false,
    url,
    mode,
    strategyReason,
    errors: [],
  };

  try {
    const processResult = await runProcess(
      'scrapling',
      ['shell', '-L', 'warning', '-c', buildScraplingShellCode()],
      {
        cwd: options.cwd,
        signal: options.signal,
        timeoutMs,
        gracefulShutdownMs: remote ? 1500 : undefined,
        env: {
          PI_WEBFETCH_CDP_URL: remote ? options.remoteSession?.cdpUrl : undefined,
          PI_WEBFETCH_REUSE_CONTEXT: reuse ? '1' : '0',
          PI_WEBFETCH_DOMAINS: reuse ? JSON.stringify(domains) : '[]',
          PI_WEBFETCH_URL: url,
          PI_WEBFETCH_MODE: mode,
          PI_WEBFETCH_STRATEGIES: JSON.stringify(strategies),
          PI_WEBFETCH_OUTPUT: outputPath,
        },
        onStdoutLine: (line) => {
          const progress = parseProgressLine(line);
          if (progress) options.onProgress?.(progress);
        },
      },
    );

    const fileResult = {
      ...(await readScraplingResult(outputPath, fallback)),
      // Driver diagnostics may contain credentials even when Python catches the error.
      stdout: remote ? undefined : processResult.stdout,
      stderr: remote ? undefined : processResult.stderr,
    };
    const firstStrategy = strategies[0];

    if (processResult.aborted) {
      return withScraplingError(fileResult, firstStrategy, 'scrapling command aborted');
    }

    if (processResult.timedOut) {
      return withScraplingError(
        fileResult,
        firstStrategy,
        `scrapling command timed out after ${timeoutMs} ms`,
      );
    }

    if (processResult.exitCode !== 0) {
      return withScraplingError(
        fileResult,
        firstStrategy,
        `scrapling command exited with code ${processResult.exitCode}`,
      );
    }

    return fileResult;
  } catch (error) {
    return withScraplingError(
      fallback,
      strategies[0],
      error instanceof Error ? error.message : String(error),
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}
