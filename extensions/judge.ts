import type { Api, Model, ModelThinkingLevel, Usage, UserMessage } from '@earendil-works/pi-ai';
import { clampThinkingLevel } from '@earendil-works/pi-ai';
import type { ModelRegistry } from '@earendil-works/pi-coding-agent';
import type { WebFetchSettings } from './types.js';
export interface WebFetchExecutionContext {
  cwd: string;
  model?: Model<Api>;
  modelRegistry?: ModelRegistry;
  isProjectTrusted(): boolean;
}

interface QualityJudgeInput {
  url: string;
  finalUrl?: string;
  strategy?: string;
  content: string;
  settings: WebFetchSettings;
  ctx: WebFetchExecutionContext;
  signal?: AbortSignal;
  onUsage?: (usage: Usage) => void;
}

interface QualityJudgeDecision {
  usable: boolean;
  reason: string;
}

export type QualityJudge = (input: QualityJudgeInput) => Promise<QualityJudgeDecision | undefined>;

const QUALITY_JUDGE_SYSTEM_PROMPT = `You judge whether fetched web content is usable for answering a user's request.
Return only JSON with this shape: {"usable": boolean, "reason": string}.
Mark usable=false when the content is mainly boilerplate, navigation, footer/legal text, a captcha/challenge/anti-bot page, an error page, or unrelated to the requested URL. Keep reason concise.`;

function parseModelRef(ref: string): { provider: string; modelId: string } | undefined {
  const slash = ref.indexOf('/');
  if (slash <= 0 || slash === ref.length - 1) return undefined;
  return { provider: ref.slice(0, slash), modelId: ref.slice(slash + 1) };
}

function resolveQualityJudgeModel(
  settings: WebFetchSettings,
  ctx: WebFetchExecutionContext,
): Model<Api> | undefined {
  if (settings.qualityJudgeModel) {
    const ref = parseModelRef(settings.qualityJudgeModel);
    if (!ref) return undefined;
    return ctx.modelRegistry?.find(ref.provider, ref.modelId);
  }

  return ctx.model;
}

function extractTextContent(response: { content: Array<{ type: string; text?: string }> }): string {
  return response.content
    .filter((content): content is { type: 'text'; text: string } => content.type === 'text')
    .map((content) => content.text)
    .join('\n');
}

function parseQualityJudgeDecision(raw: string): QualityJudgeDecision | undefined {
  const trimmed = raw.trim();
  const jsonText = trimmed.startsWith('{') ? trimmed : trimmed.match(/\{[\s\S]*\}/)?.[0];
  if (!jsonText) return undefined;

  try {
    const parsed = JSON.parse(jsonText) as Partial<QualityJudgeDecision>;
    if (typeof parsed.usable !== 'boolean') return undefined;
    return {
      usable: parsed.usable,
      reason:
        typeof parsed.reason === 'string' && parsed.reason.trim()
          ? parsed.reason.trim()
          : 'no reason',
    };
  } catch {
    return undefined;
  }
}

export function mergeUsage(current: Usage | undefined, next: Usage): Usage {
  if (!current) return next;

  const reasoning =
    current.reasoning !== undefined || next.reasoning !== undefined
      ? (current.reasoning ?? 0) + (next.reasoning ?? 0)
      : undefined;
  const cacheWrite1h =
    current.cacheWrite1h !== undefined || next.cacheWrite1h !== undefined
      ? (current.cacheWrite1h ?? 0) + (next.cacheWrite1h ?? 0)
      : undefined;

  return {
    input: current.input + next.input,
    output: current.output + next.output,
    cacheRead: current.cacheRead + next.cacheRead,
    cacheWrite: current.cacheWrite + next.cacheWrite,
    ...(cacheWrite1h !== undefined ? { cacheWrite1h } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    totalTokens: current.totalTokens + next.totalTokens,
    cost: {
      input: current.cost.input + next.cost.input,
      output: current.cost.output + next.cost.output,
      cacheRead: current.cost.cacheRead + next.cost.cacheRead,
      cacheWrite: current.cost.cacheWrite + next.cost.cacheWrite,
      total: current.cost.total + next.cost.total,
    },
  };
}

function normalizedThinkingLevel(
  level: Exclude<ModelThinkingLevel, 'off'>,
): 'minimal' | 'low' | 'medium' | 'high' {
  return level === 'xhigh' || level === 'max' ? 'high' : level;
}

function googleThinkingOptions(
  model: Model<Api>,
  level: Exclude<ModelThinkingLevel, 'off'>,
): Record<string, unknown> {
  const effort = normalizedThinkingLevel(level);
  const modelId = model.id.toLowerCase();
  const isGemini3Pro = /gemini-3(?:\.\d+)?-pro/.test(modelId);
  const isGemini3Flash =
    /gemini-3(?:\.\d+)?-flash/.test(modelId) ||
    modelId === 'gemini-flash-latest' ||
    modelId === 'gemini-flash-lite-latest';
  const isGemma4 = /gemma-?4/.test(modelId);

  if (isGemini3Pro || isGemini3Flash || isGemma4) {
    const levelMap = {
      minimal: 'MINIMAL',
      low: 'LOW',
      medium: 'MEDIUM',
      high: 'HIGH',
    } as const;
    const googleLevel =
      isGemini3Pro && (effort === 'minimal' || effort === 'low')
        ? 'LOW'
        : isGemini3Pro
          ? 'HIGH'
          : isGemma4 && (effort === 'minimal' || effort === 'low')
            ? 'MINIMAL'
            : isGemma4
              ? 'HIGH'
              : levelMap[effort];
    return { thinking: { enabled: true, level: googleLevel } };
  }

  const defaultBudgets = {
    minimal: modelId.includes('2.5-flash-lite') ? 512 : 128,
    low: 2048,
    medium: 8192,
    high: modelId.includes('2.5-pro') ? 32768 : 24576,
  };
  return { thinking: { enabled: true, budgetTokens: defaultBudgets[effort] ?? -1 } };
}

function anthropicThinkingOptions(
  model: Model<Api>,
  level: Exclude<ModelThinkingLevel, 'off'>,
): Record<string, unknown> {
  if (
    model.compat &&
    'forceAdaptiveThinking' in model.compat &&
    model.compat.forceAdaptiveThinking === true
  ) {
    const mapped = model.thinkingLevelMap?.[level];
    const effort =
      typeof mapped === 'string'
        ? mapped
        : level === 'minimal' || level === 'low'
          ? 'low'
          : level === 'medium'
            ? 'medium'
            : 'high';
    return { thinkingEnabled: true, effort };
  }

  const budgets = { minimal: 1024, low: 2048, medium: 8192, high: 16384 };
  const thinkingBudgetTokens = budgets[normalizedThinkingLevel(level)];
  const maxTokens = Math.min(model.maxTokens, thinkingBudgetTokens + 200);
  return {
    thinkingEnabled: true,
    thinkingBudgetTokens: Math.min(thinkingBudgetTokens, Math.max(0, maxTokens - 1024)),
    maxTokens,
  };
}

function qualityJudgeThinkingOptions(
  model: Model<Api>,
  level: ModelThinkingLevel,
): Record<string, unknown> {
  if (level === 'off') {
    if (model.api === 'anthropic-messages') return { thinkingEnabled: false };
    if (model.api === 'google-generative-ai' || model.api === 'google-vertex') {
      return { thinking: { enabled: false } };
    }
    return {};
  }

  switch (model.api) {
    case 'anthropic-messages':
      return anthropicThinkingOptions(model, level);
    case 'google-generative-ai':
    case 'google-vertex':
      return googleThinkingOptions(model, level);
    case 'mistral-conversations':
      return model.id === 'mistral-small-2603' ||
        model.id === 'mistral-small-latest' ||
        model.id === 'mistral-medium-3.5'
        ? { reasoningEffort: model.thinkingLevelMap?.[level] ?? 'high' }
        : { promptMode: 'reasoning' };
    case 'bedrock-converse-stream':
    case 'pi-messages':
      return { reasoning: level };
    default:
      return { reasoningEffort: level };
  }
}

export async function runQualityJudge({
  url,
  finalUrl,
  strategy,
  content,
  settings,
  ctx,
  signal,
  onUsage,
}: QualityJudgeInput): Promise<QualityJudgeDecision | undefined> {
  if (!settings.qualityJudge) return undefined;
  if (!ctx.modelRegistry) return undefined;

  const model = resolveQualityJudgeModel(settings, ctx);
  if (!model) return undefined;

  const userMessage: UserMessage = {
    role: 'user',
    timestamp: Date.now(),
    content: [
      {
        type: 'text',
        text: [
          `Requested URL: ${url}`,
          finalUrl ? `Final URL: ${finalUrl}` : undefined,
          strategy ? `Fetch strategy: ${strategy}` : undefined,
          '',
          'Fetched Markdown sample:',
          content.slice(0, 12_000),
        ]
          .filter((line): line is string => line !== undefined)
          .join('\n'),
      },
    ],
  };

  try {
    const requestedThinking = settings.qualityJudgeThinkLevel ?? 'off';
    const clampedThinking = clampThinkingLevel(model, requestedThinking as ModelThinkingLevel);
    const response = await ctx.modelRegistry.complete(
      model,
      { systemPrompt: QUALITY_JUDGE_SYSTEM_PROMPT, messages: [userMessage] },
      {
        signal,
        maxTokens: 200,
        cacheRetention: 'none',
        ...qualityJudgeThinkingOptions(model, clampedThinking),
      },
    );

    onUsage?.(response.usage);
    if (response.stopReason === 'aborted') return undefined;
    return parseQualityJudgeDecision(extractTextContent(response));
  } catch {
    return undefined;
  }
}
