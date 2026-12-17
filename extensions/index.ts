import type { Usage } from '@earendil-works/pi-ai';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { runQualityJudge, type QualityJudge, type WebFetchExecutionContext } from './judge.js';
export type { QualityJudge } from './judge.js';
import { renderWebFetchResult } from './render.js';
import { runNativeFetch, type NativeFetcher } from './native.js';
import { runPagePipeline } from './pipeline.js';
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  formatSize,
  truncateHead,
  type AgentToolUpdateCallback,
  type TruncationResult,
} from '@earendil-works/pi-coding-agent';
import { Text } from '@earendil-works/pi-tui';
import { Type } from 'typebox';

import { convertHtmlWithDefuddle } from './cli/defuddle.js';
import { isGitHubUrl, runGhFetch } from './cli/gh.js';
import type { FetchedImage, ImageFetchResult } from './cli/image.js';
import { runScraplingFetch } from './cli/scrapling.js';
import { isBilibiliUrl, isYouTubeUrl, runYtDlpFetch } from './cli/ytdlp.js';
import { normalizeMode, persistFullContent, readWebFetchSettings } from './shared.js';
import {
  DEFAULT_MODE,
  type ExtractionMode,
  type ScraplingFetchOptions,
  type ScraplingFetchResult,
  type WebFetchProgress,
  type WebFetchSettings,
} from './types.js';

/**
 * 与 `@earendil-works/pi-ai` 的 StringEnum 等价，但返回本地 typebox 的 schema。
 * pi-ai 的版本返回 pi-schema 的 Schema，和 `Type.Optional()` 混用会让 Static 推导
 * 丢成 unknown；这里用 Type.Unsafe 保留字面量类型，运行时仍是 Google 兼容的
 * `{ type: "string", enum: [...] }`。
 */
function stringEnum<T extends readonly string[]>(values: T, options?: { description?: string }) {
  return Type.Unsafe<T[number]>({ type: 'string', enum: [...values], ...options });
}

const WebFetchParams = Type.Object({
  url: Type.String({
    description: 'HTTP or HTTPS URL to inspect and fetch.',
  }),
  mode: Type.Optional(stringEnum(['markdown', 'html', 'text', 'json'] as const)),
});

export interface WebFetchInput {
  url: string;
  mode?: ExtractionMode;
}

type WebFetchErrorDetail = { strategy: string; error: string };
type WebFetchProgressUpdate = Omit<WebFetchProgress, 'strategy' | 'errors'> & {
  strategy?: string;
  errors?: WebFetchErrorDetail[];
};
export type WebFetchResultLike = Omit<ScraplingFetchResult, 'strategy' | 'errors'> & {
  strategy?: string;
  errors: WebFetchErrorDetail[];
  usage?: Usage;
};
type WebFetchOptionsLike = Omit<ScraplingFetchOptions, 'onProgress'> & {
  onProgress?: (progress: WebFetchProgressUpdate) => void;
};

export interface WebFetchDetails {
  url: string;
  finalUrl?: string;
  status?: number | string | null;
  strategy?: string;
  strategyReason?: string;
  mode: ExtractionMode;
  scraplingMode?: ExtractionMode;
  converter: 'native' | 'scrapling' | 'defuddle' | 'gh' | 'yt-dlp' | 'image';
  useDefuddle: boolean;
  usedCookies?: boolean;
  phase?: WebFetchProgress['phase'] | 'converting' | 'judging' | 'done';
  currentStrategy?: string;
  message?: string;
  contentLength?: number;
  imageMimeType?: string;
  fullOutputPath?: string;
  fallback?: {
    recommended: true;
    provider: 'browser-mcp';
    reason: 'exhausted-strategies';
    url: string;
  };
  truncation?: TruncationResult;
  errors: WebFetchErrorDetail[];
}

export type WebFetchRunner = (options: WebFetchOptionsLike) => Promise<WebFetchResultLike>;
export type DefuddleConverter = (html: string, url: string) => Promise<string>;
export type ImageFetcher = (options: {
  url: string;
  signal?: AbortSignal;
}) => Promise<ImageFetchResult>;
export type SettingsReader = (cwd: string, includeProjectSettings: boolean) => WebFetchSettings;

function extensionForMode(mode: ExtractionMode): string {
  if (mode === 'html') return 'html';
  if (mode === 'text') return 'txt';
  if (mode === 'json') return 'json';
  return 'md';
}

function formatErrors(errors: WebFetchErrorDetail[]): string {
  if (errors.length === 0) return 'No fetch error details were returned.';
  return errors.map((error) => `- ${error.strategy}: ${error.error}`).join('\n');
}

function textToolContent(text: string): [{ type: 'text'; text: string }] {
  return [{ type: 'text', text }];
}

function imageToolContent(
  text: string,
  image: FetchedImage,
): [{ type: 'text'; text: string }, { type: 'image'; data: string; mimeType: string }] {
  return [
    { type: 'text', text },
    { type: 'image', data: image.data, mimeType: image.mimeType },
  ];
}

function formatImageTooLarge(result: Exclude<ImageFetchResult, FetchedImage | undefined>): string {
  const limit = formatSize(result.maxBytes);
  const actual =
    result.contentLength !== undefined ? `${formatSize(result.contentLength)} exceeds` : 'exceeds';
  return `Image download rejected: ${actual} ${limit} limit (${result.mimeType}).`;
}

function formatImageSuccess(image: FetchedImage, mode: ExtractionMode): string {
  return [
    `URL: ${image.finalUrl}`,
    `Status: ${image.status}`,
    'Fetcher: fetch',
    'Strategy: Response Content-Type matched a supported image format.',
    `Mode: ${mode}`,
    'Converter: image',
    `Content-Type: ${image.mimeType}`,
    `Content-Length: ${image.contentLength}`,
    '',
    'Image downloaded and provided as visual input.',
  ].join('\n');
}

function formatSuccess(
  result: WebFetchResultLike,
  content: string,
  options: {
    converter: WebFetchDetails['converter'];
    useDefuddle: boolean;
    scraplingMode?: ExtractionMode;
    fullOutputPath?: string;
  },
): string {
  if (result.mode === 'json') return content;

  const header = [
    `URL: ${result.finalUrl ?? result.url}`,
    result.status !== undefined && result.status !== null ? `Status: ${result.status}` : undefined,
    result.strategy ? `Fetcher: ${result.strategy}` : undefined,
    result.strategyReason ? `Strategy: ${result.strategyReason}` : undefined,
    result.strategy !== 'remote' && result.errors.some((e) => e.strategy === 'remote')
      ? 'Warning: RemoteSession failed. Public content may be incomplete.'
      : undefined,
    `Mode: ${result.mode}`,
    options.converter !== 'gh' && options.scraplingMode && options.scraplingMode !== result.mode
      ? `Scrapling-Mode: ${options.scraplingMode}`
      : undefined,
    `Converter: ${options.converter}`,
    result.contentLength !== undefined ? `Content-Length: ${result.contentLength}` : undefined,
    options.fullOutputPath ? `Full output: ${options.fullOutputPath}` : undefined,
  ].filter((line): line is string => Boolean(line));

  return `${header.join('\n')}\n\n${content}`;
}

function formatGitHubFailureHint(stderr: string | undefined): string {
  if (stderr?.includes('HTTP 404')) {
    return 'GitHub URL matched, but GitHub returned HTTP 404. Check that the owner/repo, branch/ref, and path exist.';
  }

  return 'GitHub URL matched. Make sure GitHub CLI is installed and authenticated via `gh auth status`.';
}

function formatYtDlpFailureHint(url: string, stderr: string | undefined): string {
  const site = isBilibiliUrl(url) ? 'Bilibili' : 'YouTube';
  if (stderr && /sign in to confirm|only available when logged in/i.test(stderr)) {
    return `${site} URL matched, but it requires browser cookies. Sign in to ${site} in Chrome and retry.`;
  }
  if (stderr && /cookies-from-browser|keychain|chrome/i.test(stderr)) {
    return `${site} URL matched. Check Chrome's cookie-access permissions and sign-in state.`;
  }
  return `${site} URL matched. Make sure yt-dlp is installed and available in PATH.`;
}

function browserFallback(result: WebFetchResultLike): WebFetchDetails['fallback'] {
  if (
    result.mode === 'json' ||
    result.strategy === 'fetch' ||
    [404, 410].includes(Number(result.status)) ||
    result.errors.some(({ error }) => /^HTTP status (404|410)\b/.test(error))
  )
    return;
  return {
    recommended: true,
    provider: 'browser-mcp',
    reason: 'exhausted-strategies',
    url: result.url,
  };
}

function formatFailure(result: WebFetchResultLike, fallback: WebFetchDetails['fallback']): string {
  const stderr = result.stderr?.trim();
  const isGh = isGitHubUrl(result.url);
  const isYtDlp = isYouTubeUrl(result.url) || isBilibiliUrl(result.url);
  const hint = [
    'Web fetch failed.',
    '',
    isGh
      ? formatGitHubFailureHint(stderr)
      : isYtDlp
        ? formatYtDlpFailureHint(result.url, stderr)
        : fallback
          ? [
              'Try Chrome DevTools MCP if available before reporting failure. Discover new_page and take_snapshot via codemode if needed.',
              'Open the original requested URL in a new background tab. Read its snapshot, wait for content or scroll if needed, then close only that tab.',
              'If login or verification is required, report the blocker. Do not submit credentials or bypass challenges.',
              ...(result.errors.some(({ error }) => error.includes('ENOENT'))
                ? ['Scrapling is unavailable. Check that scrapling is on PATH.']
                : []),
            ].join('\n')
          : 'Check the URL and response type.',
    '',
    'Errors:',
    formatErrors(result.errors),
  ];

  if (stderr) {
    hint.push('', 'stderr:', stderr.slice(0, 4000));
  }

  return hint.join('\n');
}

function emitToolProgress(
  onUpdate: AgentToolUpdateCallback<WebFetchDetails> | undefined,
  params: WebFetchInput,
  details: WebFetchDetails,
) {
  onUpdate?.({
    content: [
      {
        type: 'text' as const,
        text: `webfetch ${params.url}\n${details.message ?? details.phase ?? 'running'}`,
      },
    ],
    details,
  });
}

export function createWebFetchTool(
  runner?: WebFetchRunner,
  settingsReader: SettingsReader = readWebFetchSettings,
  defuddleConverter: DefuddleConverter = convertHtmlWithDefuddle,
  ghRunner: WebFetchRunner = runGhFetch,
  qualityJudge: QualityJudge = runQualityJudge,
  ytDlpRunner: WebFetchRunner = runYtDlpFetch,
  nativeFetcher: NativeFetcher | undefined = runner ? undefined : runNativeFetch,
) {
  return {
    name: 'webfetch',
    label: 'Web Fetch',
    description:
      'Read HTTP(S) URLs as images or text. Uses gh for GitHub, yt-dlp for videos and optional Scrapling for difficult pages.',
    promptSnippet:
      'Read URLs, images, GitHub data and video transcripts with optional Scrapling fallback.',
    promptGuidelines: [
      'Use webfetch for user-provided URLs. Prefer markdown for pages and json for JSON endpoints or video metadata.',
      'Read the Full output file if more content is needed after truncation.',
      'If webfetch recommends browser fallback or the page contains only navigation, loading text or unrelated content, try Chrome DevTools MCP if available via direct tools or codemode.',
    ],
    parameters: WebFetchParams,

    async execute(
      _toolCallId: string,
      params: WebFetchInput,
      signal: AbortSignal | undefined,
      onUpdate: AgentToolUpdateCallback<WebFetchDetails> | undefined,
      ctx: WebFetchExecutionContext,
    ) {
      const mode = normalizeMode(params.mode ?? DEFAULT_MODE);
      signal?.throwIfAborted();
      const route = isGitHubUrl(params.url)
        ? 'gh'
        : isYouTubeUrl(params.url) || isBilibiliUrl(params.url)
          ? 'yt-dlp'
          : 'page';
      let result: WebFetchResultLike;
      let converter: WebFetchDetails['converter'] =
        route === 'page' ? (nativeFetcher ? 'native' : 'scrapling') : route;
      let detailScraplingMode: ExtractionMode | undefined;
      const progress = (details: WebFetchDetails) => emitToolProgress(onUpdate, params, details);
      progress({
        url: params.url,
        mode,
        converter,
        useDefuddle: false,
        phase: 'starting',
        message: 'starting webfetch',
        errors: [],
      });
      if (route === 'page') {
        const settings = settingsReader(ctx.cwd, ctx.isProjectTrusted());
        const outcome = await runPagePipeline({
          url: params.url,
          mode,
          ctx,
          signal,
          settings: { ...settings, useDefuddle: settings.useDefuddle ?? !!nativeFetcher },
          runner: runner ?? runScraplingFetch,
          nativeFetcher,
          defuddleConverter,
          qualityJudge,
          progress,
        });
        if (outcome.kind === 'too-large') {
          return {
            content: textToolContent(formatImageTooLarge(outcome)),
            details: {
              url: outcome.url,
              finalUrl: outcome.finalUrl,
              status: outcome.status,
              mode,
              converter: 'image',
              useDefuddle: false,
              contentLength: outcome.contentLength,
              imageMimeType: outcome.mimeType,
              phase: 'failed',
              errors: [{ strategy: 'fetch', error: formatImageTooLarge(outcome) }],
            } as WebFetchDetails,
          };
        }
        if (outcome.kind === 'image') {
          return {
            content: imageToolContent(formatImageSuccess(outcome, mode), outcome),
            details: {
              url: outcome.url,
              finalUrl: outcome.finalUrl,
              status: outcome.status,
              strategy: 'fetch',
              strategyReason: 'Response Content-Type matched a supported image format.',
              mode,
              converter: 'image',
              useDefuddle: false,
              contentLength: outcome.contentLength,
              imageMimeType: outcome.mimeType,
              phase: 'done',
              errors: [],
            } as WebFetchDetails,
          };
        }
        result = outcome.result;
        converter = outcome.converter;
        detailScraplingMode = outcome.scraplingMode;
      } else {
        const selectedRunner = route === 'gh' ? ghRunner : ytDlpRunner;
        result = await selectedRunner({
          url: params.url,
          mode,
          cwd: ctx.cwd,
          signal,
          onProgress: (p) =>
            progress({
              url: params.url,
              mode,
              converter,
              useDefuddle: false,
              phase: p.phase,
              currentStrategy: p.strategy,
              message: p.message,
              errors: p.errors ?? [],
            }),
        });
      }
      const useDefuddle = converter === 'defuddle';
      signal?.throwIfAborted();
      if (!result.ok || !result.content) {
        const fallback = route === 'page' ? browserFallback(result) : undefined;
        return {
          content: textToolContent(formatFailure(result, fallback)),
          details: {
            url: result.url,
            finalUrl: result.finalUrl,
            status: result.status,
            strategy: result.strategy,
            strategyReason: result.strategyReason,
            mode,
            scraplingMode: detailScraplingMode,
            converter,
            useDefuddle,
            contentLength: result.contentLength,
            phase: 'failed',
            ...(fallback ? { fallback } : {}),
            ...(result.strategy ? { currentStrategy: result.strategy } : {}),
            errors: result.errors,
          } as WebFetchDetails,
          ...(result.usage ? { usage: result.usage } : {}),
        };
      }

      const resultContent = result.content;
      const truncation = truncateHead(resultContent, {
        maxLines: DEFAULT_MAX_LINES,
        maxBytes: DEFAULT_MAX_BYTES,
      });

      let content = truncation.content;
      let fullOutputPath: string | undefined;

      if (truncation.truncated) {
        fullOutputPath = await persistFullContent(resultContent, extensionForMode(result.mode));
        content += `\n\n[Output truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}). Full output saved to: ${fullOutputPath}]`;
      }

      return {
        content: textToolContent(
          formatSuccess(result, content, {
            converter,
            useDefuddle,
            scraplingMode: detailScraplingMode,
            fullOutputPath,
          }),
        ),
        details: {
          url: result.url,
          finalUrl: result.finalUrl,
          status: result.status,
          strategy: result.strategy,
          strategyReason: result.strategyReason,
          mode: result.mode,
          scraplingMode: detailScraplingMode,
          converter,
          useDefuddle,
          usedCookies: result.usedCookies,
          contentLength: result.contentLength,
          fullOutputPath,
          truncation,
          phase: 'done',
          errors: result.errors,
        } as WebFetchDetails,
        ...(result.usage ? { usage: result.usage } : {}),
      };
    },

    renderCall(args: WebFetchInput, theme: any) {
      let text = theme.fg('toolTitle', theme.bold('webfetch '));
      text += theme.fg('accent', args.url);
      if (args.mode) text += theme.fg('dim', ` (${args.mode})`);
      return new Text(text, 0, 0);
    },

    renderResult(
      result: { content: Array<{ type: string; text?: string }>; details?: unknown },
      options: { expanded: boolean; isPartial: boolean },
      theme: any,
    ) {
      return renderWebFetchResult(result, options, theme);
    },
  };
}

function isFailedWebFetchDetails(details: unknown): details is WebFetchDetails {
  return Boolean(
    details &&
    typeof details === 'object' &&
    (details as Partial<WebFetchDetails>).phase === 'failed',
  );
}

export default function (pi: ExtensionAPI) {
  pi.registerTool(createWebFetchTool());

  pi.on('tool_result', (event) => {
    if (event.toolName !== 'webfetch') return;
    if (!isFailedWebFetchDetails(event.details)) return;
    return { isError: true };
  });
}
