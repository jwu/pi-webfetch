import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CONFIG_DIR_NAME,
  getAgentDir,
  withFileMutationQueue,
} from '@earendil-works/pi-coding-agent';

import { normalizeDomains } from './sites.js';
import {
  DEFAULT_MODE,
  type ExtractionMode,
  type QualityJudgeThinkLevel,
  type WebFetchSettings,
} from './types.js';

export const DEFAULT_COMMAND_TIMEOUT_MS = 180_000;

export interface CompletedProcess {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
}

function readSettingsFile(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function getGlobalSettingsPath(): string {
  return join(getAgentDir(), 'settings.json');
}

function getProjectSettingsPath(cwd: string): string {
  return join(cwd, CONFIG_DIR_NAME, 'settings.json');
}

function readWebfetchValue(settings: Record<string, unknown>, key: string): unknown {
  const webfetch = settings.webfetch;
  if (webfetch && typeof webfetch === 'object' && !Array.isArray(webfetch)) {
    return (webfetch as Record<string, unknown>)[key];
  }

  return undefined;
}

function readBooleanSetting(settings: Record<string, unknown>, key: string): boolean | undefined {
  const value = readWebfetchValue(settings, key);
  return typeof value === 'boolean' ? value : undefined;
}

function readStringSetting(settings: Record<string, unknown>, key: string): string | undefined {
  const value = readWebfetchValue(settings, key);
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

const QUALITY_JUDGE_THINK_LEVELS = new Set<string>([
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

function readQualityJudgeThinkLevel(
  settings: Record<string, unknown>,
): QualityJudgeThinkLevel | undefined {
  const value = readStringSetting(settings, 'qualityJudgeThinkLevel');
  return value && QUALITY_JUDGE_THINK_LEVELS.has(value)
    ? (value as QualityJudgeThinkLevel)
    : undefined;
}

function setIfDefined<T, K extends keyof T>(target: T, key: K, value: T[K] | undefined): void {
  if (value !== undefined) target[key] = value;
}

function extractWebFetchSettings(settings: Record<string, unknown>): WebFetchSettings {
  const extracted: WebFetchSettings = {};
  setIfDefined(extracted, 'useDefuddle', readBooleanSetting(settings, 'useDefuddle'));
  setIfDefined(extracted, 'qualityJudge', readBooleanSetting(settings, 'qualityJudge'));
  setIfDefined(extracted, 'qualityJudgeModel', readStringSetting(settings, 'qualityJudgeModel'));
  setIfDefined(extracted, 'qualityJudgeThinkLevel', readQualityJudgeThinkLevel(settings));
  return extracted;
}

export function readWebFetchSettings(
  cwd: string,
  includeProjectSettings: boolean,
): WebFetchSettings {
  const global = readSettingsFile(getGlobalSettingsPath());
  const settings = extractWebFetchSettings(global);
  // Connecting to a browser (especially its signed-in context) is a user-level choice.
  const remote = readWebfetchValue(global, 'remoteSession');
  if (
    remote &&
    typeof remote === 'object' &&
    'cdpUrl' in remote &&
    typeof remote.cdpUrl === 'string'
  ) {
    const cdpUrl = remote.cdpUrl.trim();
    if (URL.canParse(cdpUrl) && /^(https?|wss?):\/\//i.test(cdpUrl)) {
      settings.remoteSession = {
        cdpUrl,
        preferredDomains: normalizeDomains(
          'preferredDomains' in remote ? remote.preferredDomains : undefined,
        ),
        reuseContext: 'reuseContext' in remote && remote.reuseContext === true,
      };
    }
  }
  return {
    ...settings,
    ...(includeProjectSettings
      ? extractWebFetchSettings(readSettingsFile(getProjectSettingsPath(cwd)))
      : {}),
  };
}

export function normalizeUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) throw new Error('URL is required.');

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(
      `Unsupported URL protocol "${url.protocol}". Only http:// and https:// are allowed.`,
    );
  }

  url.hash = '';
  return url.href;
}

export function normalizeMode(mode: unknown): ExtractionMode {
  if (mode === 'html' || mode === 'text' || mode === 'markdown' || mode === 'json') return mode;
  return DEFAULT_MODE;
}

export function runProcess(
  command: string,
  args: string[],
  options: {
    cwd: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    gracefulShutdownMs?: number;
    signal?: AbortSignal;
    onStdoutLine?: (line: string) => void;
  },
): Promise<CompletedProcess> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      resolve({ exitCode: null, stdout: '', stderr: '', timedOut: false, aborted: true });
      return;
    }

    // Browser helpers may outlive the CLI and keep its stdout/stderr pipes open.
    const useProcessGroup = process.platform !== 'win32';
    const child = spawn(command, args, {
      detached: useProcessGroup,
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let stdoutLineBuffer = '';

    let forceKill: NodeJS.Timeout | undefined;
    let drainTimeout: NodeJS.Timeout | undefined;

    function terminate(signal: NodeJS.Signals) {
      if (useProcessGroup && child.pid) {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {
          // The group may already be gone. Fall back to the direct child.
        }
      }
      if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    }

    function stop(reason: 'timeout' | 'abort') {
      if (settled || timedOut || aborted) return;
      timedOut = reason === 'timeout';
      aborted = reason === 'abort';
      // Give the CDP client time to close its own tab before killing its driver.
      if (options.gracefulShutdownMs && useProcessGroup) child.kill('SIGTERM');
      else terminate('SIGTERM');
      forceKill = setTimeout(() => {
        terminate('SIGKILL');
        // Even a descendant in another session can inherit the pipes.
        drainTimeout = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
          child.unref();
          finish(child.exitCode);
        }, 250);
      }, options.gracefulShutdownMs ?? 250);
    }

    const timeout = setTimeout(
      () => stop('timeout'),
      options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
    );
    const onAbort = () => stop('abort');
    options.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      stdout += chunk;
      stdoutLineBuffer += chunk;
      while (true) {
        const newlineIndex = stdoutLineBuffer.indexOf('\n');
        if (newlineIndex === -1) break;
        const line = stdoutLineBuffer.slice(0, newlineIndex).replace(/\r$/, '');
        stdoutLineBuffer = stdoutLineBuffer.slice(newlineIndex + 1);
        options.onStdoutLine?.(line);
      }
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk;
    });

    function finish(exitCode: number | null, error?: Error) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearTimeout(forceKill);
      clearTimeout(drainTimeout);
      options.signal?.removeEventListener('abort', onAbort);
      if ((aborted || timedOut) && !drainTimeout && useProcessGroup) terminate('SIGKILL');
      if (error) {
        reject(error);
        return;
      }
      if (stdoutLineBuffer) {
        options.onStdoutLine?.(stdoutLineBuffer.replace(/\r$/, ''));
      }
      resolve({ exitCode, stdout, stderr, timedOut, aborted });
    }

    child.on('error', (error) => finish(null, error));
    child.on('close', (exitCode) => finish(exitCode));
  });
}

export async function persistFullContent(content: string, extension: string): Promise<string> {
  const tempDir = await mkdtemp(join(tmpdir(), 'pi-webfetch-'));
  const outputPath = join(tempDir, `content.${extension}`);
  await withFileMutationQueue(outputPath, async () => {
    await writeFile(outputPath, content, 'utf8');
  });
  return outputPath;
}
