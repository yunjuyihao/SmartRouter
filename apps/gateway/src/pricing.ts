/**
 * Claude API 官方标准价，2026-12-22 核对：https://platform.claude.com/docs/en/about-claude/pricing
 * 移植自 Safe Code 的 pricing.py（MIT License, Copyright (c) 2026 Safe Code contributors）。
 * 单位：纳美元 / token，顺序为 输入、输出、缓存读取、5 分钟缓存写入。1 小时缓存写入按输入价的 2 倍计。
 */
type Rates = readonly [number, number, number, number];

const RATES: Record<string, Rates> = {
  'fable-5-2': [8000, 40000, 200, 10000],
  'fable-5-1': [10000, 50000, 250, 12500],
  'fable-5': [10000, 50000, 1000, 12500],
  'opus-5-6': [4000, 20000, 200, 5000],
  'opus-5-5': [4000, 20000, 200, 5000],
  'opus-5': [5000, 25000, 500, 6250],
  'opus-4-1': [15000, 75000, 1500, 18750],
  'opus-4': [15000, 75000, 1500, 18750],
  'sonnet-5-6': [2000, 10000, 100, 2500],
  'sonnet-5-5': [2000, 10000, 100, 2500],
  'sonnet-5': [2000, 10000, 200, 2500],
  'sonnet-4-6': [3000, 15000, 300, 3750],
  'sonnet-4-5': [3000, 15000, 300, 3750],
  'sonnet-4': [3000, 15000, 300, 3750],
  'haiku-5-5': [100, 500, 10, 125],
  'haiku-4-5': [1000, 5000, 100, 1250],
};
for (const minor of [5, 6, 7, 8]) RATES[`opus-4-${minor}`] = RATES['opus-5']!;
for (const v of ['5', '5-1', '5-2']) RATES[`mythos-${v}`] = RATES[`fable-${v}`]!;
const HAIKU_LONG: Rates = [500, 2500, 50, 625];

export interface Tokens {
  input: number;
  output: number;
  cacheRead: number;
  /** 全部缓存写入（含 1 小时档） */
  cacheWrite: number;
  /** 其中 1 小时档的缓存写入 */
  cacheWrite1h: number;
}

export function modelKey(model: string): string {
  return model.replace(/^claude-/, '').replace(/\[1m\]$/, '').replace(/-\d{8}$/, '');
}

/** 估算费用（纳美元）；未知模型返回 null。 */
export function priceNanos(model: string, t: Tokens): number | null {
  if (!model.startsWith('claude-')) return null;
  const name = modelKey(model);
  let rates = RATES[name];
  if (!rates) return null;
  if (name === 'haiku-5-5' && t.input + t.cacheRead + t.cacheWrite > 100_000) rates = HAIKU_LONG;
  const [inp, out, read, write5m] = rates;
  const hour = Math.min(t.cacheWrite, t.cacheWrite1h);
  return t.input * inp + t.output * out + t.cacheRead * read + (t.cacheWrite - hour) * write5m + hour * 2 * inp;
}

/**
 * OpenAI API 标准价（Codex 用），2026-12-12 核对：https://developers.openai.com/api/docs/pricing
 * 单位：纳美元 / token，顺序为 输入、缓存读取、输出、缓存写入（30 分钟档；null 表示该模型没有单独的写入价，按输入价计）。
 * 例外：gpt-6.3-astra 按管理员设定，以官方价的 1/2 折算（2026-12-17 起，历史用量也按此重算）。
 * long：单次请求输入超过 272K 时按长上下文价（输入、缓存读取、缓存写入 ×2，输出 ×1.5，与价格表一致）；false 表示没有长上下文价。
 */
type OpenAiRates = { rates: readonly [number, number, number, number | null]; long: boolean };
const OPENAI_RATES: Record<string, OpenAiRates> = {
  'gpt-6.3-astra': { rates: [8000 / 2, 400 / 2, 40000 / 2, 10000 / 2], long: true },
  'gpt-6.2-astra': { rates: [8000, 400, 40000, 10000], long: true },
  'gpt-6.2-sol': { rates: [2000, 100, 10000, 2500], long: true },
  'gpt-6.1-sol': { rates: [2000, 100, 10000, 2500], long: true },
  'gpt-6.1-terra': { rates: [1000, 50, 5000, 1250], long: true },
  'gpt-6-astra': { rates: [10000, 1000, 50000, 12500], long: true },
  'gpt-6-sol': { rates: [2000, 200, 10000, 2500], long: true },
  'gpt-6-luna': { rates: [100, 10, 500, 125], long: true },
  'gpt-5.6-sol': { rates: [5000, 500, 30000, 6250], long: true },
  'gpt-5.6-terra': { rates: [2000, 200, 12000, 2500], long: true },
  'gpt-5.6-luna': { rates: [200, 20, 1200, 250], long: true },
  'gpt-5.5': { rates: [5000, 500, 30000, null], long: true },
  'gpt-5.4': { rates: [2500, 250, 15000, null], long: true },
  'gpt-5.4-mini': { rates: [750, 75, 4500, null], long: false },
};
const OPENAI_LONG_CONTEXT = 272_000;

/**
 * Codex 按次计费的工具（管理员 2026-12-18 设定，纳美元/次）。记录里没有它们的 token 数：
 * 图片生成走单独的图片模型，记录只写了生成了一张图（不写画质），按每张 $0.10 估算；
 * 联网搜索的内容已经作为输入 token 计入，这里补上每次 $0.01 的搜索费（OpenAI API 的价格）。
 */
export const CODEX_IMAGE_NANOS = 100_000_000;
export const CODEX_SEARCH_NANOS = 10_000_000;
/**
 * Claude Code 的 WebSearch 工具（管理员 2026-12-18 设定）：它另发一次带联网搜索的 API 请求，这次请求的用量不写进对话记录，
 * 记录里只有工具结果里的搜索次数（searchCount）。按 Claude API 的搜索费每次 $0.01 计（$10/千次）。
 */
export const CLAUDE_SEARCH_NANOS = 10_000_000;

export function openAiModelKey(model: string): string {
  return model.replace(/-\d{4}-\d{2}-\d{2}$/, '');
}

/** 按 OpenAI API 标准价估算 Codex 一次请求的费用（纳美元）；未知模型返回 null。 */
export function priceOpenAiNanos(model: string, t: Tokens): number | null {
  const entry = OPENAI_RATES[openAiModelKey(model)];
  if (!entry) return null;
  const [inp, read, out, write] = entry.rates;
  const long = entry.long && t.input + t.cacheRead + t.cacheWrite > OPENAI_LONG_CONTEXT;
  const k = long ? 2 : 1;
  return (t.input * inp + t.cacheRead * read + t.cacheWrite * (write ?? inp)) * k + t.output * out * (long ? 1.5 : 1);
}

/**
 * Antigravity（agy）里 Gemini 模型按 Gemini API 官方标准价（付费档）计，2026-12-19 核对：https://ai.google.dev/gemini-api/docs/pricing
 * 单位：纳美元 / token，顺序为 输入、输出（含思考）、缓存读取。Gemini 4 现在只有隐式缓存、没有缓存写入费，缓存写入按输入价计。
 * agy 报的用量（2026-12-19 实测）：inputTokens 不含命中缓存的部分，outputTokens 已含思考 token，三者相加等于 totalTokens，所以直接相乘即可。
 */
const GEMINI_RATES: Record<string, readonly [number, number, number]> = {
  'gemini-4-carbon': [4000, 20000, 200],
  'gemini-4-neon': [3000, 15000, 150],
  'gemini-4-hydrogen': [1500, 7500, 75],
  'gemini-helium': [1500, 7500, 75],
};
/** Orchestrator 没有单独的 API 价格：按它跑的底层模型计（agy 里显示为 Orchestrator (Neon) / Orchestrator (Carbon)） */
GEMINI_RATES['gemini-pro-orchestrator-neon'] = GEMINI_RATES['gemini-4-neon']!;
GEMINI_RATES['gemini-pro-orchestrator'] = GEMINI_RATES['gemini-4-carbon']!;

/** agy 的模型名：去掉思考强度后缀（gemini-4-neon-high → gemini-4-neon）。 */
export const agyModelKey = (model: string) => model.replace(/-(none|low|medium|high|xhigh|max)$/, '');

/** 按 API 标准价估算 Antigravity 一次请求的费用（纳美元）：其中的 Claude 模型按 Claude API 价格；未知模型返回 null。 */
export function priceAgyNanos(model: string, t: Tokens): number | null {
  const key = agyModelKey(model);
  if (key.startsWith('claude-')) return priceNanos(key, t);
  const rates = GEMINI_RATES[key];
  if (!rates) return null;
  const [inp, out, read] = rates;
  return (t.input + t.cacheWrite) * inp + t.output * out + t.cacheRead * read;
}
