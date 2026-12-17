export const DEFAULT_MODE = 'markdown' as const;

export type ExtractionMode = 'markdown' | 'html' | 'text' | 'json';
export type FetchStrategy = 'fetcher' | 'stealthy' | 'remote';
export type FetcherName = FetchStrategy | 'gh' | 'yt-dlp';

export interface SiteStrategyMapping {
  domains: string[];
  strategies: FetchStrategy[];
  reason: string;
}

export interface WebFetchError {
  strategy: FetcherName | 'defuddle';
  error: string;
}

export interface WebFetchProgress {
  phase: 'starting' | 'trying' | 'extracting' | 'failed' | 'success';
  strategy?: FetcherName;
  message: string;
  errors?: WebFetchError[];
}

export type QualityJudgeThinkLevel =
  | 'off'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max';

export interface RemoteSessionSettings {
  cdpUrl: string;
  reuseContext?: boolean;
  preferredDomains?: string[];
}

export interface WebFetchSettings {
  remoteSession?: RemoteSessionSettings;
  useDefuddle?: boolean;
  qualityJudge?: boolean;
  qualityJudgeModel?: string;
  qualityJudgeThinkLevel?: QualityJudgeThinkLevel;
}

export interface WebFetchResult {
  ok: boolean;
  url: string;
  finalUrl?: string;
  status?: number | string | null;
  strategy?: FetcherName;
  strategyReason?: string;
  mode: ExtractionMode;
  content?: string;
  contentLength?: number;
  outputPath?: string;
  errors: WebFetchError[];
  stdout?: string;
  stderr?: string;
  usedCookies?: boolean;
}

export interface WebFetchOptions {
  url: string;
  mode?: ExtractionMode;
  cwd: string;
  signal?: AbortSignal;
  strategies?: FetchStrategy[];
  remoteSession?: RemoteSessionSettings;
  onProgress?: (progress: WebFetchProgress) => void;
}

export type ScraplingError = WebFetchError;
export type ScraplingFetchResult = WebFetchResult;
export type ScraplingFetchOptions = WebFetchOptions;
