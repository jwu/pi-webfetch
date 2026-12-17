import { normalizeUrl } from './shared.js';
import type { ExtractionMode } from './types.js';
import { discardBody, readBody, readImageResponse, type ImageFetchResult } from './cli/image.js';

const MAX_DOCUMENT_BYTES = 8 * 1024 * 1024;
const ACCEPT = {
  markdown: 'text/markdown, text/html;q=0.9, */*;q=0.8',
  html: 'text/html, application/xhtml+xml, */*;q=0.8',
  text: 'text/plain, text/html;q=0.9, */*;q=0.8',
  json: 'application/json, */*;q=0.5',
};

type Metadata = { url: string; finalUrl: string; status: number };
export type NativeResult =
  | ImageFetchResult
  | (Metadata &
      (
        | { kind: 'document'; format: 'html' | 'text' | 'json' | 'markdown'; content: string }
        | { kind: 'failure'; error: string; terminal: boolean }
      ));
export type NativeFetcher = (options: {
  url: string;
  mode: ExtractionMode;
  signal?: AbortSignal;
  skipHtml?: boolean;
  fetchImpl?: (input: string, init: RequestInit) => Promise<Response>;
}) => Promise<NativeResult>;

function decode(bytes: Uint8Array, type: string, html: boolean) {
  const charset = /charset\s*=\s*["']?([\w.-]+)/i;
  const head = html ? Buffer.from(bytes.subarray(0, 1024)).toString('latin1') : '';
  const encoding =
    type.match(charset)?.[1] ?? head.match(/<meta\s[^>]*charset\s*=\s*["']?([\w.-]+)/i)?.[1];
  return new TextDecoder(encoding, { fatal: true }).decode(bytes);
}

export const runNativeFetch: NativeFetcher = async ({
  url: raw,
  mode,
  signal,
  skipHtml = false,
  fetchImpl = fetch,
}) => {
  const url = normalizeUrl(raw);
  const timeout = AbortSignal.timeout(10_000);
  const response = await fetchImpl(url, {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { Accept: ACCEPT[mode] },
  });
  const meta = { url, finalUrl: response.url || url, status: response.status };
  const type = response.headers.get('content-type') ?? '';
  const mime = type.split(';', 1)[0].trim().toLowerCase();
  async function failure(error: string, terminal = true): Promise<NativeResult> {
    await discardBody(response);
    return { ...meta, kind: 'failure', error, terminal };
  }
  if (!response.ok)
    return failure(
      `HTTP status ${response.status}`,
      mode === 'json' || [404, 410].includes(response.status),
    );
  if (mode !== 'json' && mime.startsWith('image/')) return readImageResponse(response, url);
  const format =
    mime === 'text/html' || mime === 'application/xhtml+xml'
      ? 'html'
      : mime === 'application/json' || mime.endsWith('+json')
        ? 'json'
        : mime === 'text/markdown' || mime === 'text/x-markdown'
          ? 'markdown'
          : mime === 'text/plain'
            ? 'text'
            : undefined;
  if (mode === 'json' && format !== 'json')
    return failure(`Expected a JSON response, received ${mime || 'unknown content type'}.`);
  if (!format || (mode === 'html' && format !== 'html') || (skipHtml && format === 'html')) {
    await discardBody(response);
    return undefined;
  }
  const bytes = await readBody(response, MAX_DOCUMENT_BYTES);
  if (!bytes) return failure('Document exceeds the 8 MiB native download limit.');
  const content = decode(bytes, type, format === 'html');
  if (format === 'json') {
    try {
      JSON.parse(content);
    } catch {
      return failure('Invalid JSON response.');
    }
  }
  return { ...meta, kind: 'document', format, content };
};

export async function extractDocument(html: string, mode: 'html' | 'text') {
  const { parseHTML } = await import('linkedom');
  const { document } = parseHTML(html);
  for (const node of document.querySelectorAll('script,style,template,nav,footer,[hidden]'))
    node.remove();
  const root =
    document.querySelector<HTMLElement>('main, article, [role="main"]') ??
    document.querySelector('body') ??
    document.documentElement;
  if (!root || (!root.textContent?.trim() && !root.querySelector('img,video,audio'))) return '';
  return (mode === 'html' ? root.outerHTML : root.innerText).trim();
}
