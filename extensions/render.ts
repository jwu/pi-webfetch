import { formatSize } from '@earendil-works/pi-coding-agent';
import { Text } from '@earendil-works/pi-tui';
import type { WebFetchDetails } from './index.js';
function formatPipeline(details: WebFetchDetails): string {
  if (details.converter === 'native') return `${details.mode} via fetch`;
  if (details.converter === 'image') return 'image download';
  if (details.converter === 'gh') return `${details.mode} via gh`;
  if (details.converter === 'yt-dlp') return `${details.mode} via yt-dlp`;
  if (details.mode === 'markdown') {
    return details.converter === 'defuddle' ? 'markdown via defuddle' : 'markdown via scrapling';
  }
  return `${details.mode} via scrapling`;
}

function formatFailedAttempts(count: number): string | undefined {
  if (count === 0) return undefined;
  return `${count} ${count === 1 ? 'attempt' : 'attempts'}`;
}

function formatRenderSummary(details: WebFetchDetails, theme: any): string {
  if (details.phase && details.phase !== 'done') {
    const phase =
      details.phase === 'failed'
        ? theme.fg('warning', details.phase)
        : theme.fg('accent', details.phase);
    const cliName =
      details.converter === 'gh'
        ? 'gh'
        : details.converter === 'yt-dlp'
          ? 'yt-dlp'
          : details.converter === 'image' ||
              details.currentStrategy === 'fetch' ||
              details.converter === 'native'
            ? 'fetch'
            : 'scrapling';
    const cli = theme.fg('customMessageLabel', cliName);
    const strategy =
      details.currentStrategy && details.currentStrategy !== cliName
        ? theme.fg('dim', ` ${details.currentStrategy}`)
        : '';
    const message = details.message ? theme.fg('dim', ` — ${details.message}`) : '';
    return `${phase}: ${cli}${strategy}${message}`;
  }

  const status =
    details.errors.length > 0 && !details.strategy
      ? theme.fg('error', 'failed')
      : theme.fg('success', 'done');
  const pieces = [
    details.strategy,
    formatPipeline(details),
    details.usedCookies ? 'cookies' : undefined,
    details.truncation?.truncated ? 'truncated' : undefined,
    formatFailedAttempts(details.errors.length),
  ].filter(Boolean);

  return pieces.length > 0 ? `${status} ${theme.fg('dim', pieces.join(' | '))}` : status;
}

function formatTreeLines(lines: string[], theme: any): string {
  return lines
    .map((line, index) => {
      const branch = index === lines.length - 1 ? '└─ ' : '├─ ';
      return theme.fg('dim', branch) + line;
    })
    .join('\n');
}

function renderOutputLines(output: string, theme: any): string[] {
  return output.split('\n').map((line) => theme.fg('toolOutput', line));
}

function getCollapsedPreviewOutput(output: string): string {
  if (!output.startsWith('URL: ')) return output;
  const bodyStart = output.indexOf('\n\n');
  if (bodyStart === -1) return output;
  return output.slice(bodyStart + 2);
}

export function renderWebFetchResult(
  result: { content: Array<{ type: string; text?: string }>; details?: unknown },
  options: { expanded: boolean; isPartial: boolean },
  theme: any,
): Text {
  const details = result.details as WebFetchDetails | undefined;
  if (!details) return new Text(theme.fg('error', 'webfetch: missing details'), 0, 0);

  const summaryLines = [formatRenderSummary(details, theme)];
  const textContent = result.content.find((content) => content.type === 'text');
  const output = textContent?.text ?? '';

  if (options.isPartial) {
    if (details.errors.length > 0) {
      const last = details.errors.at(-1);
      if (last) summaryLines.push(theme.fg('warning', `${last.strategy}: ${last.error}`));
    }
    return new Text(formatTreeLines(summaryLines, theme), 0, 0);
  }

  const size = details.contentLength !== undefined ? formatSize(details.contentLength) : undefined;
  if (size) summaryLines[0] += theme.fg('muted', ` | ${size}`);

  let text = formatTreeLines(summaryLines, theme);

  if (!options.expanded) {
    if (output) {
      const previewOutput = getCollapsedPreviewOutput(output);
      const rawLines = previewOutput.split('\n');
      const renderedLines = renderOutputLines(previewOutput, theme);
      const maxPreviewLines = 20;
      const previewLines = renderedLines.slice(0, maxPreviewLines);
      const remaining = rawLines.length - previewLines.length;
      text += `\n\n${previewLines.join('\n')}`;

      if (remaining > 0) {
        text += theme.fg('muted', `\n... (${remaining} more lines, ctrl+o to expand)`);
      }
    }
  } else if (output) {
    text += `\n\n${renderOutputLines(output, theme).join('\n')}`;
  }

  // ToolExecutionComponent renders image content blocks after this card. Rendering one
  // here too duplicates it and reserves an empty image-sized area inside the card.
  return new Text(text, 0, 0);
}
