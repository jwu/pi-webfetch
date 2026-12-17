import type { Usage } from '@earendil-works/pi-ai';
import { isPreferredDomain, normalizeDomains } from './sites.js';
import { strategiesForUrl } from './cli/scrapling.js';
import { mergeUsage, type QualityJudge, type WebFetchExecutionContext } from './judge.js';
import { extractDocument, type NativeFetcher } from './native.js';
import type { FetchedImage, OversizeImage } from './cli/image.js';
import type {
  DefuddleConverter,
  WebFetchDetails,
  WebFetchResultLike,
  WebFetchRunner,
} from './index.js';
import type { ExtractionMode, FetchStrategy, WebFetchSettings } from './types.js';

interface Options {
  url: string;
  mode: ExtractionMode;
  ctx: WebFetchExecutionContext;
  signal?: AbortSignal;
  settings: WebFetchSettings;
  nativeFetcher?: NativeFetcher;
  runner: WebFetchRunner;
  defuddleConverter: DefuddleConverter;
  qualityJudge: QualityJudge;
  progress: (details: WebFetchDetails) => void;
}

// Only reject strong signals. Short API answers and lists of links can be valid documents.
function unusable(content: string, mode: ExtractionMode) {
  const text = (
    mode === 'html' && content.length < 8192 ? content.replace(/<[^>]+>/g, ' ') : content
  ).trim();
  if (!text && mode === 'html' && /<(?:img|audio|video)\b/i.test(content)) return;
  if (!text) return 'empty content';
  if (text.length > 1500) return;
  const intro = text.replace(/^[#*\s]+/, '').replace(/\s+/g, ' ');
  if (
    /^(?:loading(?: (?:page|content|data))?|please wait|加载中|正在加载|请稍候)[.。…\s]*$/i.test(
      intro,
    )
  )
    return 'loading placeholder';
  if (
    /^(?:(?:please )?(?:sign|log) in to (?:continue|view (?:this (?:page|content|post)|more))|请(?:先)?登录(?:后(?:查看|继续)|以继续))[.。!！…\s]*$/i.test(
      intro,
    )
  )
    return 'login required';
  // Some JavaScript shells reduce to a single sign-in link after extraction.
  if (/^\[(?:log ?in|sign in|登录|登入)\]\([^\s)]+\)$/i.test(intro)) return 'login required';
  const links = text.match(/\[[^\]\n]+\]\([^\s)]+\)/g);
  if (
    links &&
    links.length >= 3 &&
    links.every((link) =>
      /^\[(?:home|menu|about|contact|privacy(?: policy)?|terms(?: of service)?|sign in|log in|首页|关于|登录|隐私政策)\]/i.test(
        link,
      ),
    ) &&
    !text.replace(/\[[^\]\n]+\]\([^\s)]+\)/g, '').replace(/[\s|·*•-]/g, '')
  )
    return 'navigation only';
  if (
    /^(?:just a moment\.{3}|checking your browser before accessing|verify (?:that )?you are human|enable javascript and cookies to continue|(?:please |you need to )?enable javascript to (?:run|view|continue|use)\b)/i.test(
      intro,
    )
  )
    return 'challenge or JavaScript placeholder';
}

type PageOutcome =
  | FetchedImage
  | OversizeImage
  | {
      kind: 'page';
      result: WebFetchResultLike;
      converter: WebFetchDetails['converter'];
      scraplingMode?: ExtractionMode;
    };

export async function runPagePipeline(options: Options): Promise<PageOutcome> {
  const { url, mode, ctx, settings, nativeFetcher, progress } = options;
  const config = mode === 'json' ? undefined : settings.remoteSession;
  const preferredDomains = normalizeDomains(config?.preferredDomains);
  const preferred = isPreferredDomain(url, preferredDomains);
  const remoteSession = config && {
    ...config,
    preferredDomains,
    reuseContext: preferred && config.reuseContext === true,
  };
  const budget = remoteSession ? 80_000 : 60_000;
  const deadline = AbortSignal.timeout(budget);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const strategies = strategiesForUrl(url);
  const attempts: Array<'fetch' | FetchStrategy> = mode === 'json' ? [] : [...strategies];
  if (nativeFetcher && (mode === 'json' || strategies[0] !== 'stealthy')) attempts.unshift('fetch');
  if (preferred) attempts.unshift('remote');
  else if (remoteSession) attempts.push('remote');
  const useDefuddle = mode === 'markdown' && settings.useDefuddle !== false;
  const errors: WebFetchResultLike['errors'] = [];
  let missingScrapling = false;
  let usage: Usage | undefined;
  let result: WebFetchResultLike = { url, mode, ok: false, errors };
  let converter: WebFetchDetails['converter'] = 'native';
  let scraplingMode: ExtractionMode | undefined;
  try {
    for (const strategy of attempts) {
      signal.throwIfAborted();
      const native = strategy === 'fetch';
      if (!native && missingScrapling) continue;
      converter = native ? 'native' : useDefuddle ? 'defuddle' : 'scrapling';
      scraplingMode = native ? undefined : useDefuddle ? 'html' : mode;
      const report = (
        phase: WebFetchDetails['phase'],
        message: string,
        extra: WebFetchResultLike['errors'] = [],
      ) =>
        progress({
          url,
          mode,
          phase,
          converter,
          scraplingMode,
          useDefuddle: converter === 'defuddle',
          currentStrategy: strategy,
          message,
          errors: [...errors, ...extra],
        });
      let convert = useDefuddle;
      let check = true;
      if (native) {
        if (!nativeFetcher) continue;
        report('trying', 'requesting URL');
        const response = await nativeFetcher({
          url,
          mode,
          signal,
          skipHtml: mode === 'markdown' && !useDefuddle,
        }).catch((error) => {
          signal.throwIfAborted();
          errors.push({ strategy, error: String(error) });
          return undefined;
        });
        signal.throwIfAborted();
        if (!response) {
          if (mode === 'json' && !errors.length)
            errors.push({ strategy, error: 'Expected a JSON response.' });
          continue;
        }
        if (response.kind === 'image' || response.kind === 'too-large') return response;
        result = {
          ok: false,
          url: response.url,
          finalUrl: response.finalUrl,
          status: response.status,
          mode,
          strategy,
          errors: [],
        };
        if (response.kind === 'failure') {
          errors.push({ strategy, error: response.error });
          if (response.terminal) break;
          continue;
        }
        const html = response.format === 'html';
        if (html && mode === 'markdown' && !useDefuddle) continue;
        convert = html && useDefuddle;
        if (convert) converter = 'defuddle';
        check = response.format !== 'json';
        result.content = response.content;
        if (html && (mode === 'text' || mode === 'html')) {
          try {
            result.content = await extractDocument(response.content, mode);
          } catch (error) {
            errors.push({ strategy, error: String(error) });
            continue;
          }
        }
      } else {
        result = await options.runner({
          url,
          mode: scraplingMode,
          cwd: ctx.cwd,
          signal,
          strategies: [strategy],
          ...(strategy === 'remote' ? { remoteSession } : {}),
          onProgress: (p) => report(p.phase, p.message, p.errors),
        });
        signal.throwIfAborted();
        errors.push(...result.errors);
        if (
          strategy === 'remote' &&
          remoteSession?.reuseContext &&
          result.finalUrl &&
          !isPreferredDomain(result.finalUrl, preferredDomains)
        ) {
          errors.push({ strategy, error: 'RemoteSession left the allowed domains.' });
          continue;
        }
        if (!result.ok || !result.content) {
          if (result.errors.some((e) => /HTTP status (404|410)\b/.test(e.error))) break;
          missingScrapling = result.errors.some((e) => /ENOENT/.test(e.error));
          continue;
        }
      }
      let content = result.content ?? '';
      if (convert) {
        report('converting', `converting HTML with Defuddle (${strategy})`);
        try {
          content = await options.defuddleConverter(content, result.finalUrl ?? result.url);
        } catch (error) {
          const message = `defuddle: ${error instanceof Error ? error.message : String(error)}`;
          errors.push({ strategy, error: message });
          report('failed', message);
          continue;
        }
      }
      signal.throwIfAborted();
      let reason = check ? unusable(content, mode) : !content.trim() ? 'empty content' : undefined;
      if (!reason && check && mode === 'markdown' && settings.qualityJudge) {
        report('judging', `judging content quality (${strategy})`);
        const judgement = await options
          .qualityJudge({
            url,
            finalUrl: result.finalUrl,
            strategy,
            content,
            settings,
            ctx,
            signal,
            onUsage: (next) => {
              usage = mergeUsage(usage, next);
            },
          })
          .catch(() => undefined);
        signal.throwIfAborted();
        if (judgement && !judgement.usable) reason = `quality-judge: ${judgement.reason}`;
      }
      if (reason) {
        errors.push({ strategy, error: reason });
        report('failed', reason);
        continue;
      }
      return {
        kind: 'page',
        converter,
        scraplingMode,
        result: {
          ...result,
          ok: true,
          mode,
          content,
          contentLength: content.length,
          errors,
          usage,
        },
      };
    }
    signal.throwIfAborted();
  } catch (error) {
    options.signal?.throwIfAborted();
    if (!deadline.aborted) throw error;
    errors.push({
      strategy: 'pipeline',
      error: `Page fetch timed out after ${budget / 1000} seconds.`,
    });
  }
  return {
    kind: 'page',
    converter,
    scraplingMode,
    result: { ...result, ok: false, mode, content: undefined, errors, usage },
  };
}
