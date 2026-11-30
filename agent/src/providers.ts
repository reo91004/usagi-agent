// 브리핑·채팅용 JSON만 받는 뇌. Gemini·OpenAI·Genspark는 공식 HTTP, Codex·Antigravity(agy)는 CLI 한 번.
// 코드 수정 요청은 붙이지 않는다. API 뇌의 채팅은 읽기 전용 맥락 도구만 받는다(tools — Gemini·OpenAI·Claude API, 호출 횟수 상한). 키는 로그와 오류 문장에 넣지 않는다.
// 키가 없거나 codex가 없으면 한국어로 실패한다. local로 조용히 넘어가지 않는다.
//
// Codex 는 codex exec 한 번으로 브리핑·채팅 JSON, 그리고 뒤에서 도는 정리(feature-brain.ts: 끝난 할 일 판정·진행 확인·지식그래프·프로필 학습).
// 도구·사용자 MCP 는 붙이지 않는다(CODEX_ARGS). 코드 고치기(fixer.ts)·MCP 읽기는 provider 와 상관없이 Claude Code 경로다.
// agy 도 같다: agy -p … --output-format json --sandbox 한 번(agyExec, 답 형식이 틀릴 때만 --json-schema 로 한 번 더). 같은 뒤쪽 기능을 돌린다.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, mkdirSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { findOnPath, spawnSpec } from "./plat.ts";
import { createAgyWarm, type AgyWarm } from "./agy-warm.ts";
import { MCP_NAME, cliToolGuide, ensureAgyMcp, openGate, type GateDecide } from "./mcp-http.ts";
import { PERMISSION_TTL_MS } from "./permissions.ts";
import { AGY_PREFIX, codexMcpArgs, connectorGuide, type CliMcpServer } from "./cli-mcp.ts";
import type { ContentBlock } from "./attachments.ts";
import { DEFAULT_GENERAL_MODEL, HOME_DIR, type BrainProvider, type Config } from "./config.ts";

// redirect: 키를 싣는 요청은 "error"(리다이렉트를 따라가 다른 곳에 키를 보내지 않는다)
export type FetchLike = (input: string, init?: { method?: string; headers?: Record<string, string>; body?: string; redirect?: "error" | "follow" | "manual"; signal?: AbortSignal }) => Promise<Response>;

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  opts?: { input?: string; timeout?: number; cwd?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal },
) => Promise<{ stdout: string; stderr?: string }>;

// 첨부 블록(attachments.ts — 글·그림·PDF)을 공급자마다의 입력 모양으로. 예전엔 Claude Code 경로만 받고 API 키 연결은 버렸다
const geminiPart = (b: ContentBlock) => (b.type === "text" ? { text: b.text } : { inlineData: { mimeType: b.source.media_type, data: b.source.data } });
const openaiPart = (b: ContentBlock) => (b.type === "text" ? b
  : b.type === "image" ? { type: "image_url", image_url: { url: `data:${b.source.media_type};base64,${b.source.data}` } }
  : { type: "file", file: { filename: b.title ?? "attachment.pdf", file_data: `data:application/pdf;base64,${b.source.data}` } });

export type ProviderDeps = {
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  execFile?: ExecFileLike;
  commandExists?: (name: string) => boolean;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal; // 채팅 정지: 진행 중인 요청·자식 프로세스를 끊는다
};

// API 뇌의 채팅 읽기 도구(ctx-tools.ts ctxApiTools): 공급자별 도구 호출을 이 모양 하나로 받는다. 결과는 글(잘린 것)
export type ApiTool = { name: string; description: string; schema: Record<string, unknown> };
export type ApiToolRun = { tools: ApiTool[]; call: (name: string, args: unknown) => Promise<string>; onCall?: (name: string, args: unknown) => void };
export type ApiUsage = { inTokens: number; outTokens: number };
// tools: 채팅 읽기 도구(없으면 JSON 한 번). onUsage: 응답마다 API 가 알려 준 토큰(뒤에서 도는 기능의 금액 계산)
export type ApiOpts = { tools?: ApiToolRun; onUsage?: (u: ApiUsage) => void };
// Genspark 는 chat/completions 모양은 같지만 도구 호출을 받는지 확인하지 못해(키 없이 시험 불가) 뺀다
export const API_TOOL_PROVIDERS: readonly string[] = ["gemini", "openai", "anthropic"];
export const TOOL_MAX_ROUNDS = 4; // 도구를 부르는 차례 상한(다음 차례는 도구 없이 최종 JSON)
export const TOOL_MAX_CALLS = 8; // 도구 호출 총 상한(넘는 호출은 실행하지 않고 그렇게 알린다)
const TOOL_CAPPED = "도구 호출 상한(8번)을 넘어 실행하지 않았다. 지금까지 얻은 것으로 답해라";
const jsonTail = (tools?: ApiToolRun) => (tools ? "JSON만 답하라. 읽기 도구는 꼭 필요할 때만 불러라. 코드 수정은 하지 마라." : "JSON만 답하라. 도구 호출이나 코드 수정은 하지 마라.");

type Turn = { text: string; calls: { id: string; name: string; args: unknown }[]; msgs: (results: string[]) => unknown[] };
// 도구 호출 루프: step 이 공급자 형식으로 한 번 보내고(final = 도구 선택 끔), 도구를 부르면 결과를 이어 붙여 다시. 마지막 글을 돌려준다
async function toolLoop(tr: ApiToolRun | undefined, step: (hist: unknown[], final: boolean) => Promise<Turn>): Promise<string> {
  const hist: unknown[] = [];
  for (let rounds = 0, used = 0; ; rounds++) {
    const final = !tr || rounds >= TOOL_MAX_ROUNDS;
    const turn = await step(hist, final);
    if (final || !turn.calls.length) return turn.text;
    const results: string[] = [];
    for (const c of turn.calls) {
      if (used++ >= TOOL_MAX_CALLS) { results.push(TOOL_CAPPED); continue; }
      tr.onCall?.(c.name, c.args);
      results.push(await tr.call(c.name, c.args));
    }
    hist.push(...turn.msgs(results));
  }
}
const argsOf = (raw: unknown): unknown => { if (typeof raw !== "string") return raw ?? {}; try { return JSON.parse(raw || "{}"); } catch { return {}; } }; // 모델이 준 인자 글이 깨졌으면 빈 인자로(도구가 알려 준다)

// 출처: https://ai.google.dev/gemini-api/docs/changelog — 새 프로젝트는 3.8 Flash 권장(2.5 는 예전에 쓰던 계정만 열려 새 사용자는 404)
// 기본 모델이 404 면 키로 목록을 받아 가장 새 flash 로 한 번 더 보낸다(geminiJson)
export const GEMINI_DEFAULT_MODEL = "gemini-3.8-flash";
// 출처: https://developers.openai.com/api/docs/models/gpt-4.1-mini — Model ID `gpt-4.1-mini`
export const OPENAI_DEFAULT_MODEL = "gpt-4.1-mini";

export const MISSING_GEMINI_KEY = "Gemini API 키가 없어요. CY_AGENT_GEMINI_API_KEY, GEMINI_API_KEY, 또는 설정의 brain.geminiApiKey를 넣어 주세요.";
export const MISSING_OPENAI_KEY = "OpenAI API 키가 없어요. CY_AGENT_OPENAI_API_KEY, OPENAI_API_KEY, 또는 설정의 brain.openaiApiKey를 넣어 주세요.";
export const MISSING_GENSPARK_KEY = "Genspark 키가 없어요. 터미널에서 gsk login 을 하거나, 설정에서 키를 붙여 넣어 주세요(CY_AGENT_GENSPARK_API_KEY 도 돼요).";
export const MISSING_ANTHROPIC_KEY = "Claude API 키가 없어요. CY_AGENT_ANTHROPIC_API_KEY, 또는 설정의 brain.anthropicApiKey를 넣어 주세요.";
export const MISSING_CODEX = "codex 명령을 찾을 수 없어요. Codex CLI를 설치한 뒤 다시 시도해 주세요.";
export const MISSING_AGY = "agy 명령을 찾을 수 없어요. Antigravity CLI(agy)를 설치하고 터미널에서 로그인한 뒤 다시 시도해 주세요.";
export const LOCAL_ONLY = "로컬 뇌는 브리핑·채팅만 답해요.";

// 출처: https://ai.google.dev/api/generate-content — POST /v1beta/{model}:generateContent, 헤더 x-goog-api-key
export const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/models";
// 출처: https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create/ — Authorization: Bearer
export const OPENAI_URL = "https://api.openai.com/v1/chat/completions";
// Claude API(Messages). 헤더 x-api-key · anthropic-version, JSON 은 output_config.format(json_schema)로 받는다
export const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
export const ANTHROPIC_VERSION = "2023-06-01";
// Genspark LLM 프록시(OpenAI 호환). Authorization: Bearer gsk-… · GET /models · POST /chat/completions
// 출처: 공식 CLI @genspark/cli 의 `gsk init-pi` 설정(provider genspark-llm-proxy, api openai-completions, maxTokensField max_tokens)
export const GENSPARK_URL = "https://www.genspark.ai/api/llm_proxy/v1";
export const GENSPARK_PRICING = "https://www.genspark.ai/pricing";

function nonempty(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  return s || undefined;
}

export function geminiKey(cfg: Pick<Config, "brain">, env: NodeJS.ProcessEnv): string | undefined {
  return nonempty(env.CY_AGENT_GEMINI_API_KEY) ?? nonempty(env.GEMINI_API_KEY) ?? nonempty(cfg.brain?.geminiApiKey);
}

export function openaiKey(cfg: Pick<Config, "brain">, env: NodeJS.ProcessEnv): string | undefined {
  return nonempty(env.CY_AGENT_OPENAI_API_KEY) ?? nonempty(env.OPENAI_API_KEY) ?? nonempty(cfg.brain?.openaiApiKey);
}

// gsk login(공식 CLI)이 남긴 키: ~/.genspark-tool-cli/config.json 의 api_key. 읽기만 하고 그 파일은 고치지 않는다.
// 설정에 복사해 두지 않고 쓸 때마다 읽는다(다시 로그인해 키가 바뀌어도 따라간다)
// 홈은 넘겨받은 env 의 HOME(테스트는 임시 홈). HOME 이 없는 env 를 따로 넘기면 진짜 홈을 읽지 않는다
export function gskLoginPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const home = nonempty(env.HOME) ?? nonempty(env.USERPROFILE) ?? (env === process.env ? homedir() : undefined);
  return home ? join(home, ".genspark-tool-cli", "config.json") : undefined;
}
export function gskLoginKey(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const path = gskLoginPath(env);
  if (!path) return undefined;
  try {
    const v = JSON.parse(readFileSync(path, "utf8"))?.api_key;
    return typeof v === "string" && /^gsk-\S+$/.test(v.trim()) ? v.trim() : undefined;
  } catch {
    return undefined; // 없거나 깨졌으면 없는 것과 같다(내용은 오류 글에 넣지 않는다)
  }
}

// 환경변수 > 설정 > gsk login 파일
export function gensparkKey(cfg: Pick<Config, "brain">, env: NodeJS.ProcessEnv): string | undefined {
  return nonempty(env.CY_AGENT_GENSPARK_API_KEY) ?? nonempty(cfg.brain?.gensparkApiKey) ?? gskLoginKey(env);
}

export function anthropicKey(cfg: Pick<Config, "brain">, env: NodeJS.ProcessEnv): string | undefined {
  return nonempty(env.CY_AGENT_ANTHROPIC_API_KEY) ?? nonempty(cfg.brain?.anthropicApiKey);
}

// 뇌가 쓸 준비가 됐나(키·명령이 있나). claude-code 는 여기서 모른다(로그인은 SDK 로만 안다) → undefined
export function brainKeyReady(cfg: Pick<Config, "brain">, env: NodeJS.ProcessEnv = process.env): boolean | undefined {
  const p = cfg.brain?.provider ?? "claude-code";
  if (p === "gemini") return !!geminiKey(cfg, env);
  if (p === "openai") return !!openaiKey(cfg, env);
  if (p === "anthropic") return !!anthropicKey(cfg, env);
  if (p === "genspark") return !!gensparkKey(cfg, env);
  if (p === "codex") return commandOnPath("codex", env);
  if (p === "agy") return commandOnPath("agy", env); // 로그인은 호출할 때 안다(데스크톱은 agy models 로 미리 본다)
  if (p === "local") return true;
  return undefined;
}

// Claude API 모델: models.general 이 Claude 모델이면 그것, 아니면(Gemini 이름 등) 기본 Claude 모델
export function resolveAnthropicModel(general: string | undefined, override?: string): string {
  const chosen = (override ?? "").trim() || (general ?? "").trim();
  return chosen.startsWith("claude-") ? chosen : DEFAULT_GENERAL_MODEL;
}

// models.general을 쓰되, Claude 기본 이름이면 그 API의 짧고 싼 모델로 바꾼다
export function resolveHttpModel(provider: "gemini" | "openai", general: string | undefined, override?: string): string {
  const chosen = (override ?? "").trim() || (general ?? "").trim();
  if (chosen && chosen !== DEFAULT_GENERAL_MODEL && !chosen.startsWith("claude-")) return chosen;
  return provider === "gemini" ? GEMINI_DEFAULT_MODEL : OPENAI_DEFAULT_MODEL;
}

function tryParse(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
}

export function parseModelJson(text: string, fail: string): unknown {
  const trimmed = text.trim();
  const direct = tryParse(trimmed);
  if (direct !== undefined) return direct;
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) {
    const sliced = tryParse(trimmed.slice(start, end + 1));
    if (sliced !== undefined) return sliced;
  }
  throw new Error(fail);
}

// ---- 잘못된 키(401·403) 기억 ----
// 키 지문(해시 앞부분)만 남긴다. 키가 바뀌면 지문이 달라져 저절로 풀린다. 성공하면 바로 지운다
export type KeyProvider = "gemini" | "openai" | "anthropic" | "genspark";
const KEY_PROVIDERS: readonly string[] = ["gemini", "openai", "anthropic", "genspark"];
const KEY_LABEL: Record<KeyProvider, string> = { gemini: "Gemini", openai: "OpenAI", anthropic: "Claude", genspark: "Genspark" };
const badKeys = new Map<KeyProvider, string>();
const noCredit = new Map<KeyProvider, string>(); // 키는 맞는데 크레딧이 없다고 답한 키(Genspark 무료 플랜)
let onAuthChange: (() => void) | undefined;
const fingerprint = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 16);
export class BrainAuthError extends Error {}
// 사용량·크레딧·한도를 다 써서 이 AI 가 지금 못 답함. exhausted = 한참(구독 한도·크레딧·하루 한도), rate = 잠깐(분당 한도).
// resetsAt: 풀리는 시각(ms, 알 때만). brain-fallback.ts 가 다음 AI 로 넘길지 정한다
export type LimitKind = "exhausted" | "rate";
export class BrainLimitError extends Error {
  provider: string; kind: LimitKind; resetsAt?: number;
  constructor(message: string, provider: string, kind: LimitKind, resetsAt?: number) { super(message); this.provider = provider; this.kind = kind; this.resetsAt = resetsAt; }
}
export const authFailText = (p: KeyProvider) => p === "genspark" ? "Genspark 키가 맞지 않아요(gsk login 을 다시 해 주세요)" : `${KEY_LABEL[p]} API 키가 맞지 않아요. 키를 확인해 주세요`;
// 키는 맞지만 쓸 크레딧이 없음(Genspark 는 무료 플랜이면 API·LLM 프록시를 못 쓴다)
export class BrainCreditError extends Error {}
export const GENSPARK_NO_CREDIT = `Genspark 크레딧이 필요해요(무료 플랜은 API를 못 써요). 요금제: ${GENSPARK_PRICING}`;
export const creditFailText = (p: KeyProvider) => p === "genspark" ? "Genspark 키는 맞지만 크레딧이 필요해요" : `${KEY_LABEL[p]} 키는 맞지만 크레딧이 필요해요`;
// 상태가 바뀌면(키가 틀림 ↔ 다시 됨) 부른다(main 이 SSE status 로 알린다)
export function onBrainAuthChange(fn: (() => void) | undefined) { onAuthChange = fn; }
function markIn(map: Map<KeyProvider, string>, p: KeyProvider, key: string, bad: boolean): boolean {
  const fp = fingerprint(key);
  const was = map.get(p) === fp;
  if (bad) map.set(p, fp);
  else if (was) map.delete(p);
  return was !== bad;
}
function markAuth(p: KeyProvider, key: string, bad: boolean) {
  // 401·403 이면 키가 틀린 것이고, 크레딧 표시는 그 키로 다시 확인될 때까지 내려 둔다. 성공하면 둘 다 푼다
  const changed = [markIn(badKeys, p, key, bad), ...(bad ? [] : [markIn(noCredit, p, key, false)])].some(Boolean);
  if (changed) try { onAuthChange?.(); } catch { /* 알림 실패는 무시 */ }
}
function markCredit(p: KeyProvider, key: string) {
  const changed = [markIn(badKeys, p, key, false), markIn(noCredit, p, key, true)].some(Boolean);
  if (changed) try { onAuthChange?.(); } catch { /* 알림 실패는 무시 */ }
}
function activeKey(cfg: Pick<Config, "brain">, env: NodeJS.ProcessEnv): { p: KeyProvider; key: string } | undefined {
  const p = cfg.brain?.provider;
  if (!p || !KEY_PROVIDERS.includes(p)) return undefined;
  const key = p === "gemini" ? geminiKey(cfg, env) : p === "openai" ? openaiKey(cfg, env) : p === "genspark" ? gensparkKey(cfg, env) : anthropicKey(cfg, env);
  return key ? { p: p as KeyProvider, key } : undefined;
}
// 지금 쓰는 키가 인증 오류를 받은 그 키인가(뇌가 키 방식이 아니면 false)
export function brainAuthFailed(cfg: Pick<Config, "brain">, env: NodeJS.ProcessEnv = process.env): boolean {
  const a = activeKey(cfg, env);
  return !!a && badKeys.get(a.p) === fingerprint(a.key);
}
// 지금 쓰는 키가 「크레딧이 필요해요」를 받은 그 키인가
export function brainCreditNeeded(cfg: Pick<Config, "brain">, env: NodeJS.ProcessEnv = process.env): boolean {
  const a = activeKey(cfg, env);
  return !!a && noCredit.get(a.p) === fingerprint(a.key);
}
export function resetBrainAuth() { badKeys.clear(); noCredit.clear(); }

// Retry-After(초) → 풀리는 시각(ms)
function retryAfterAt(res: Response): number | undefined {
  const s = Number(res.headers.get("retry-after"));
  return s > 0 ? Date.now() + s * 1000 : undefined;
}

// reason: 본문에서 이유 한 줄을 뽑는 함수(있으면 400 같은 실패에 덧붙인다 — 키는 넣지 않는다)
async function readError(res: Response, fail: string, auth?: { provider: KeyProvider; key: string }, reason?: (body: string) => string | undefined, limit?: (status: number, body: string) => LimitKind | undefined): Promise<never> {
  const body = await res.text().catch(() => "");
  if (auth && (res.status === 401 || res.status === 403)) {
    markAuth(auth.provider, auth.key, true);
    throw new BrainAuthError(`${authFailText(auth.provider)} (HTTP ${res.status}).`);
  }
  const why = reason && res.status === 400 ? reason(body) : undefined;
  const clean = why && auth ? why.split(auth.key).join("…") : why;
  const text = `${fail} (HTTP ${res.status}${clean ? `: ${clean}` : ""}).`;
  const kind = limit?.(res.status, body);
  if (kind && auth) throw new BrainLimitError(text, auth.provider, kind, retryAfterAt(res));
  throw new Error(text);
}

const geminiPicked = new Map<string, string>(); // 키 → 기본 대신 쓰는 모델(이 실행 동안만)
const geminiLites = new Map<string, string | undefined>(); // 키 → 붐빌 때 넘어갈 flash-lite(이 실행 동안만)

async function geminiLite(key: string, fetchImpl: FetchLike): Promise<string | undefined> {
  if (!geminiLites.has(key)) geminiLites.set(key, await newestGeminiFlash(key, fetchImpl, true));
  return geminiLites.get(key);
}

// 'gemini-3.8-flash' 같은 일반 flash 중 가장 새 것. lite·preview·image·tts 등은 뺀다.
// lite: true 면 'gemini-3.5-flash-lite' 같은 flash-lite 중 가장 새 것
export function bestGeminiFlash(ids: string[], lite = false): string | undefined {
  const re = lite ? /^gemini-(\d+(?:\.\d+)*)-flash-lite$/ : /^gemini-(\d+(?:\.\d+)*)-flash$/;
  const ver = (id: string) => (re.exec(id)?.[1] ?? "").split(".").filter(Boolean).map(Number);
  const cmp = (a: number[], b: number[]) => {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const d = (b[i] ?? 0) - (a[i] ?? 0);
      if (d) return d;
    }
    return 0;
  };
  return ids.filter((id) => (ver(id)[0] ?? 0) > 0).sort((a, b) => cmp(ver(a), ver(b)))[0];
}

// 출처: https://ai.google.dev/api/models#method:-models.list — GET /v1beta/models, generateContent 되는 것만
async function newestGeminiFlash(key: string, fetchImpl: FetchLike, lite = false): Promise<string | undefined> {
  try {
    const res = await fetchImpl(`${GEMINI_URL}?pageSize=1000`, { method: "GET", headers: { "x-goog-api-key": key } });
    if (!res.ok) return undefined;
    const data = asRecord(tryParse(await res.text()));
    const models = Array.isArray(data?.models) ? data.models as { name?: string; supportedGenerationMethods?: string[] }[] : [];
    const ids = models
      .filter((m) => m?.supportedGenerationMethods?.includes("generateContent"))
      .map((m) => String(m?.name ?? "").replace(/^models\//, ""));
    return bestGeminiFlash(ids, lite);
  } catch {
    return undefined;
  }
}

// Gemini 가 붐비면(503·500) 또는 너무 자주 보내면(429) 이만큼 쉬고 다시 보낸다
// 출처: 2026-10 무료 키로 시험 — 3.5~3.8 flash 는 503(high demand)이 계속, flash-lite 는 바로 답했다
export const GEMINI_RETRY_MS = [2_000, 5_000];
// 429 본문이 「N초 뒤 다시」(RetryInfo)를 주면 그만큼 기다렸다 다시. 이보다 길면 기다리지 않고 바로 알린다
export const GEMINI_MAX_WAIT_MS = 60_000;
const BUSY = new Set([429, 500, 503]);

// 429 본문(google.rpc QuotaFailure·RetryInfo) 읽기.
// 출처: 2026-10 무료 키로 시험 — gemini-3.8-flash 무료 등급은 quotaId GenerateRequestsPerDayPerProjectPerModel-FreeTier,
// quotaValue 20(모델마다 하루 20번), retryDelay "62128s"(태평양 시각 자정까지). 분당 한도는 PerMinute 이고 retryDelay 가 몇십 초다
export function geminiQuota(body: string): { day: boolean; waitMs?: number; limit?: number } {
  const err = asRecord(asRecord(tryParse(body))?.error);
  const details = Array.isArray(err?.details) ? err!.details as Record<string, any>[] : [];
  let day = false, limit: number | undefined, waitMs: number | undefined;
  for (const d of details) {
    for (const v of Array.isArray(d?.violations) ? d.violations : []) {
      if (/PerDay/i.test(String(v?.quotaId ?? ""))) {
        day = true;
        const n = Number(v?.quotaValue);
        if (Number.isFinite(n) && n > 0) limit = n;
      }
    }
    const m = /^(\d+(?:\.\d+)?)s$/.exec(String(d?.retryDelay ?? ""));
    if (m) waitMs = Math.ceil(Number(m[1]) * 1000);
  }
  return { day, ...(waitMs !== undefined ? { waitMs } : {}), ...(limit !== undefined ? { limit } : {}) };
}

type GeminiFail = { fail: true; status: number; day?: boolean; limit?: number; until?: number };
const isFail = (x: Response | GeminiFail): x is GeminiFail => (x as GeminiFail).fail === true;

function geminiFailText(f: { status: number; day?: boolean; limit?: number }): string {
  if (f.day) return `오늘 쓸 수 있는 Gemini 무료 사용량을 다 썼어요(무료 키는 모델마다 하루 ${f.limit ? `${f.limit}번` : "횟수"}이 정해져 있어요). 내일 다시 쓰거나, 결제를 켠 키를 넣어 주세요`;
  if (f.status === 503 || f.status === 500) return "Gemini가 지금 붐벼서 답하지 못했어요. 잠시 뒤 다시 보내 주세요";
  if (f.status === 429) return "Gemini 사용량 한도에 걸렸어요(무료 키는 1분·하루 횟수가 정해져 있어요). 잠시 뒤 다시 보내 주세요";
  return "Gemini 요청이 실패했어요";
}

// 하루 한도를 다 쓴 모델 — 키 지문:모델 → 다시 쓸 수 있는 때(ms). 그때까지는 그 모델을 건너뛰고 바로 flash-lite 로(헛걸음 요청을 줄인다)
const geminiSpent = new Map<string, { until: number; limit?: number }>();

type GeminiOpts = { system?: string; model?: string; blocks?: ContentBlock[]; fetch?: FetchLike; sleep?: (ms: number) => Promise<void>; env?: NodeJS.ProcessEnv; now?: () => number; signal?: AbortSignal } & ApiOpts;
export async function geminiJson(cfg: Pick<Config, "brain" | "models">, prompt: string, schema: unknown, opts: GeminiOpts = {}): Promise<unknown> {
  const text = await toolLoop(opts.tools, (hist, final) => geminiTurn(cfg, prompt, schema, opts, hist, final));
  return parseModelJson(text, "Gemini 응답에서 JSON을 읽지 못했어요.");
}

// 요청 한 번(붐비면 쉬었다 다시·lite 로 넘어가기 포함). hist = 지금까지의 도구 호출·결과 대화
async function geminiTurn(cfg: Pick<Config, "brain" | "models">, prompt: string, schema: unknown, opts: GeminiOpts, hist: unknown[], final: boolean): Promise<Turn> {
  const env = opts.env ?? process.env;
  const key = geminiKey(cfg, env);
  if (!key) throw new Error(MISSING_GEMINI_KEY);
  const chosen = resolveHttpModel("gemini", cfg.models?.general, opts.model);
  const picked = chosen === GEMINI_DEFAULT_MODEL ? geminiPicked.get(key) : undefined;
  const fetchImpl = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  const body = JSON.stringify({
    ...(opts.system ? { systemInstruction: { parts: [{ text: opts.system }] } } : {}),
    contents: [{ role: "user", parts: [{ text: `${prompt}\n\n${jsonTail(opts.tools)}` }, ...(opts.blocks ?? []).map(geminiPart)] }, ...hist],
    generationConfig: { responseMimeType: "application/json", responseJsonSchema: schema },
    ...(opts.tools ? { tools: [{ functionDeclarations: opts.tools.tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.schema })) }], ...(final ? { toolConfig: { functionCallingConfig: { mode: "NONE" } } } : {}) } : {}),
  });
  // 키는 헤더에만. URL 쿼리에 넣지 않는다(로그·에러에 남기 쉬움).
  const send = async (model: string) => {
    try {
      return await fetchImpl(`${GEMINI_URL}/${encodeURIComponent(model)}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body,
        signal: opts.signal,
      });
    } catch {
      throw new Error("Gemini 요청을 보내지 못했어요.");
    }
  };
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const spentTag = (model: string) => `${fingerprint(key)}:${model}`;
  const spent = (model: string) => (geminiSpent.get(spentTag(model))?.until ?? 0) > now();
  // 한 모델에 보내기. 붐비면(429·500·503) retry 일 때만 쉬었다 다시(429 본문의 retryDelay > Retry-After > GEMINI_RETRY_MS).
  // 하루 한도(429 PerDay)는 기다려도 소용없어 바로 실패(그 모델은 그때까지 건너뛴다)
  // retry 가 함수면 처음 붐빌 때 물어본다(lite 로 넘어갈 수 있으면 여기서 기다리지 않는다)
  const tryModel = async (model: string, retry: boolean | (() => Promise<boolean>)): Promise<Response | GeminiFail> => {
    let r = await send(model);
    for (let i = 0; ; i++) {
      if (!BUSY.has(r.status)) return r;
      const text = await r.text().catch(() => "");
      const q = r.status === 429 ? geminiQuota(text) : { day: false };
      if (q.day) {
        const until = now() + (q.waitMs ?? 3_600_000);
        geminiSpent.set(spentTag(model), { until, ...(q.limit ? { limit: q.limit } : {}) });
        return { fail: true, status: 429, day: true, until, ...(q.limit ? { limit: q.limit } : {}) };
      }
      const after = Number(r.headers.get("retry-after"));
      const wait = q.waitMs ?? (after > 0 ? after * 1000 : GEMINI_RETRY_MS[i]);
      if (typeof retry === "function") retry = await retry();
      if (!retry || i >= GEMINI_RETRY_MS.length || wait > GEMINI_MAX_WAIT_MS) return { fail: true, status: r.status };
      await sleep(wait);
      r = await send(model);
    }
  };
  // 붐빌 때 넘어갈 flash-lite(같은 키에서 flash 는 막혀도 lite 는 바로 답하는 일이 많다 — 하루 한도도 모델마다 따로다)
  const first = picked ?? chosen;
  const liteOf = async () => {
    if (/-lite$/.test(first)) return undefined;
    const lite = await geminiLite(key, fetchImpl);
    return lite && lite !== first && !spent(lite) ? lite : undefined;
  };
  let out: Response | GeminiFail;
  const early = spent(first) ? await liteOf() : undefined;
  if (spent(first) && !early) {
    const sp = geminiSpent.get(spentTag(first));
    out = { fail: true, status: 429, day: true, ...(sp ? { until: sp.until } : {}), ...(sp?.limit ? { limit: sp.limit } : {}) }; // 다 쓴 모델에 또 보내지 않는다(넘어갈 lite 도 없다)
  } else if (early) {
    out = await tryModel(early, true);
    if (!isFail(out) && !out.ok) { await out.text().catch(() => ""); const sp = geminiSpent.get(spentTag(first)); out = { fail: true, status: 429, day: true, ...(sp ? { until: sp.until } : {}), ...(sp?.limit ? { limit: sp.limit } : {}) }; } // lite 도 못 쓰면 원래 이유(하루 한도)
  } else {
    let lite: string | undefined;
    out = await tryModel(first, async () => !(lite = await liteOf()));
    if (isFail(out) && (lite ??= out.day ? await liteOf() : undefined)) {
      const second = await tryModel(lite, true);
      if (!isFail(second) && second.ok) out = second;
      else if (!isFail(second)) {
        // lite 가 이 계정에 없으면(404) 다음부터 묻지 않는다. 사용자에게는 원래 모델의 이유를 보인다
        if (second.status === 404) geminiLites.set(key, undefined);
        await second.text().catch(() => "");
      }
    }
  }
  // 기본 모델이 이 계정에 없으면(404) 목록에서 가장 새 flash 를 골라 한 번 더
  if (!isFail(out) && out.status === 404 && chosen === GEMINI_DEFAULT_MODEL && !picked) {
    const best = await newestGeminiFlash(key, fetchImpl);
    if (best && best !== chosen) {
      await out.text().catch(() => "");
      out = await tryModel(best, true);
      if (!isFail(out) && out.ok) geminiPicked.set(key, best);
    }
  }
  if (isFail(out)) {
    const text = `${geminiFailText(out)} (HTTP ${out.status}).`;
    if (out.day) throw new BrainLimitError(text, "gemini", "exhausted", out.until);
    if (out.status === 429) throw new BrainLimitError(text, "gemini", "rate");
    throw new Error(text);
  }
  const res = out;
  if (!res.ok) return readError(res, geminiFailText({ status: res.status }), { provider: "gemini", key }, geminiReason);
  markAuth("gemini", key, false);
  const raw = await res.text();
  const data = asRecord(parseModelJson(raw, "Gemini 응답에서 JSON을 읽지 못했어요."));
  const cand = (data?.candidates as { content?: { parts?: { text?: string; functionCall?: { id?: string; name?: string; args?: unknown } }[] }; finishReason?: string }[] | undefined)?.[0];
  const parts = cand?.content?.parts;
  const text = Array.isArray(parts) ? parts.map((p) => p?.text ?? "").join("") : "";
  const um = asRecord(data?.usageMetadata);
  opts.onUsage?.({ inTokens: Number(um?.promptTokenCount ?? 0), outTokens: Number(um?.candidatesTokenCount ?? 0) + Number(um?.thoughtsTokenCount ?? 0) });
  const calls = (Array.isArray(parts) ? parts : []).flatMap((p) => (p?.functionCall?.name ? [{ id: p.functionCall.id ?? "", name: p.functionCall.name, args: p.functionCall.args ?? {} }] : []));
  // 도구를 부르는 차례: 받은 content 를 그대로 되돌려 보낸다(thoughtSignature 가 들어 있다)
  if (calls.length) return { text, calls, msgs: (rs) => [cand!.content, { role: "user", parts: calls.map((c, i) => ({ functionResponse: { ...(c.id ? { id: c.id } : {}), name: c.name, response: { result: rs[i] } } })) }] };
  // 빈 답: 안전 필터·길이 초과 등 이유를 알 수 있으면 알려 준다
  if (!text.trim()) {
    const block = String(asRecord(data?.promptFeedback)?.blockReason ?? "");
    const why = String(cand?.finishReason ?? "");
    if (block || /SAFETY|BLOCKLIST|PROHIBITED|SPII|RECITATION/.test(why)) throw new Error("Gemini가 안전 필터로 답을 막았어요. 말을 조금 바꿔서 다시 보내 주세요");
    if (why === "MAX_TOKENS") throw new Error("Gemini 답이 너무 길어 중간에 끊겼어요. 조금 더 짧게 물어봐 주세요");
    throw new Error("Gemini가 빈 답을 보냈어요. 잠시 뒤 다시 보내 주세요");
  }
  return { text, calls: [], msgs: () => [] };
}

// Gemini 오류 본문의 이유 한 줄(400 스키마 거절 등). 키는 본문에 없지만 혹시 몰라 키 모양은 지운다
function geminiReason(body: string): string | undefined {
  const m = asRecord(asRecord(tryParse(body))?.error)?.message;
  if (typeof m !== "string" || !m.trim()) return undefined;
  return m.replace(/AIza[\w-]{20,}/g, "…").split("\n")[0].slice(0, 160);
}

// OpenAI strict 출력은 모든 속성이 required · additionalProperties false 여야 한다(아니면 400 — 우리 스키마엔 선택 속성이 많다).
// 선택 속성은 "없음" 자리를 더해 required 로 바꾸고, 답을 받은 뒤 그 자리를 지워 원래 모양으로 되돌린다(openaiUnstrict).
// 원래 null 이 "지우기"인 속성(할 일 link·note)은 null 과 구분하려고 따로 표식 {"_omit":true} 를 쓴다
const OMIT = { type: "object", additionalProperties: false, required: ["_omit"], properties: { _omit: { type: "boolean", enum: [true] } } };
type Sch = Record<string, any>;
const nullable = (s: Sch | undefined): boolean => !!s && (s.type === "null" || (Array.isArray(s.type) && s.type.includes("null")) || (s.anyOf ?? []).some(nullable));
export function openaiStrict(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const s = raw as Sch, out: Sch = { ...s };
  if (s.items) out.items = openaiStrict(s.items);
  for (const k of ["anyOf", "oneOf", "allOf"]) if (Array.isArray(s[k])) out[k] = s[k].map(openaiStrict);
  if (s.properties) {
    const req = new Set<string>(s.required ?? []);
    out.properties = Object.fromEntries(Object.entries<Sch>(s.properties).map(([k, v]) => {
      const sv = openaiStrict(v) as Sch;
      if (req.has(k)) return [k, sv];
      const none = nullable(v) ? OMIT : { type: "null" };
      return [k, { anyOf: [sv, none], description: `${v.description ? `${v.description} ` : ""}(안 줄 때는 ${nullable(v) ? '{"_omit":true}' : "null"})` }];
    }));
    out.required = Object.keys(s.properties);
    out.additionalProperties = false;
  }
  return out;
}
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
export function openaiUnstrict(value: unknown, raw: unknown): any {
  if (!raw || typeof raw !== "object" || value === null || typeof value !== "object") return value;
  const s = raw as Sch;
  if (Array.isArray(value)) return s.items ? value.map((v) => openaiUnstrict(v, s.items)) : value;
  if (!s.properties) {
    const obj = (s.anyOf ?? s.oneOf ?? []).find((b: Sch) => b?.properties);
    return obj ? openaiUnstrict(value, obj) : value;
  }
  const req = new Set<string>(s.required ?? []), out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (UNSAFE_KEYS.has(k)) continue; // 모델 답은 믿지 않는다: out[k] 로 쓰면 프로토타입이 바뀌는 키는 버린다
    const prop = s.properties[k];
    if (prop && !req.has(k)) {
      if (v === null && !nullable(prop)) continue;
      if (nullable(prop) && v && typeof v === "object" && (v as Sch)._omit === true) continue;
    }
    out[k] = openaiUnstrict(v, prop);
  }
  return out;
}

// OpenAI 모양(chat/completions) 한 번: 시스템 글 + strict json_schema. OpenAI·Genspark 가 함께 쓴다(주소·키·이름만 다르다).
// 키는 헤더에만, 리다이렉트는 따라가지 않는다. 답의 글(choices[0].message.content)만 돌려준다
type ChatSpec = {
  url: string; label: string; provider: KeyProvider; key: string; model: string;
  // 실패 응답 → 사람이 읽을 글(없으면 「<label> 요청이 실패했어요」). 본문은 오류 글에 그대로 넣지 않는다
  failText?: (status: number, body: string) => string | undefined;
  retry?: { sleep?: (ms: number) => Promise<void> }; // 붐비면(429·500·503) GEMINI_RETRY_MS 대로 다시
  // 다시 보내도 소용없는 실패(예: OpenAI 크레딧 없음 insufficient_quota) — 그러면 쉬지 않고 바로 알린다
  noRetry?: (status: number, body: string) => boolean;
  limit?: (status: number, body: string) => LimitKind | undefined; // 사용량·한도 실패면 BrainLimitError 로
};
type ChatOpts = { system?: string; blocks?: ContentBlock[]; fetch?: FetchLike; signal?: AbortSignal } & ApiOpts;
async function chatCompletionsText(spec: ChatSpec, prompt: string, schema: unknown, opts: ChatOpts): Promise<string> {
  const fetchImpl = opts.fetch ?? fetch;
  const tail = jsonTail(opts.tools);
  const messages = [
    ...(opts.system ? [{ role: "system", content: opts.system }] : []),
    { role: "user", content: opts.blocks?.length ? [{ type: "text", text: `${prompt}\n\n${tail}` }, ...opts.blocks.map(openaiPart)] : `${prompt}\n\n${tail}` },
  ];
  const toolDefs = opts.tools?.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.schema } }));
  return toolLoop(opts.tools, async (hist, final): Promise<Turn> => {
    const body = JSON.stringify({
      model: spec.model,
      messages: [...messages, ...hist],
      response_format: { type: "json_schema", json_schema: { name: "cy_brain", strict: true, schema: openaiStrict(schema) } },
      ...(toolDefs ? { tools: toolDefs, ...(final ? { tool_choice: "none" } : {}) } : {}),
    });
    const send = async () => {
      try {
        return await fetchImpl(spec.url, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${spec.key}` },
          body,
          redirect: "error",
          signal: opts.signal,
        });
      } catch {
        throw new Error(`${spec.label} 요청을 보내지 못했어요.`);
      }
    };
    let res = await send();
    let failBody: string | undefined; // 재시도 판단에 이미 읽은 실패 본문(본문은 한 번만 읽힌다)
    if (spec.retry) {
      const sleep = spec.retry.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
      for (const wait of GEMINI_RETRY_MS) {
        if (!BUSY.has(res.status)) break;
        const after = Number(res.headers.get("retry-after"));
        const text = await res.text().catch(() => "");
        if (spec.noRetry?.(res.status, text)) { failBody = text; break; }
        await sleep(after > 0 ? Math.min(after * 1000, 30_000) : wait);
        res = await send();
      }
    }
    if (!res.ok) {
      if (spec.failText && res.status !== 401 && res.status !== 403) {
        const text = failBody ?? await res.text().catch(() => "");
        const msg = `${spec.failText(res.status, text) ?? `${spec.label} 요청이 실패했어요`} (HTTP ${res.status}).`;
        const kind = spec.limit?.(res.status, text);
        if (kind) throw new BrainLimitError(msg, spec.provider, kind, retryAfterAt(res));
        throw new Error(msg);
      }
      return readError(res, `${spec.label} 요청이 실패했어요`, { provider: spec.provider, key: spec.key });
    }
    const data = asRecord(parseModelJson(await res.text(), `${spec.label} 응답에서 JSON을 읽지 못했어요.`));
    const u = asRecord(data?.usage);
    opts.onUsage?.({ inTokens: Number(u?.prompt_tokens ?? 0), outTokens: Number(u?.completion_tokens ?? 0) });
    const msg = (data?.choices as { message?: { content?: unknown; tool_calls?: { id: string; function: { name: string; arguments: string } }[] } }[] | undefined)?.[0]?.message;
    const content = msg?.content;
    const text = typeof content === "string"
      ? content
      : Array.isArray(content) ? content.map((p) => (asRecord(p)?.text as string) ?? "").join("") : "";
    const tc = msg?.tool_calls ?? [];
    return {
      text,
      calls: tc.map((c) => ({ id: c.id, name: c.function.name, args: argsOf(c.function.arguments) })),
      msgs: (rs) => [{ role: "assistant", content: msg?.content ?? null, tool_calls: tc }, ...tc.map((c, i) => ({ role: "tool", tool_call_id: c.id, content: rs[i] }))],
    };
  });
}

// OpenAI 실패 본문 {"error":{"code","type","message"}} 의 code(없으면 type)
const openaiErrorCode = (body: string): string | undefined => {
  try { const e = asRecord(asRecord(JSON.parse(body))?.error); return (e?.code ?? e?.type) as string | undefined; } catch { return undefined; }
};
export const OPENAI_BILLING_URL = "https://platform.openai.com/settings/organization/billing";
// 크레딧 없음(insufficient_quota)은 기다려도 안 풀린다 — 다시 보내지 않는다
export const openaiNoRetry = (status: number, body: string) => status === 429 && openaiErrorCode(body) === "insufficient_quota";
const openaiLimit = (status: number, body: string): LimitKind | undefined => status !== 429 ? undefined : openaiErrorCode(body) === "insufficient_quota" ? "exhausted" : "rate";
// 429 를 이유별로: 크레딧 없음 · 너무 잦음. 400 은 OpenAI 가 준 이유 한 줄(키 모양 글자는 가림)
export function openaiFailText(status: number, body: string): string | undefined {
  const code = openaiErrorCode(body);
  if (status === 429 && code === "insufficient_quota") return `OpenAI 크레딧이 없어요. 결제를 켜고 크레딧을 충전한 뒤 다시 보내 주세요(ChatGPT 구독과 API 요금은 따로예요): ${OPENAI_BILLING_URL}`;
  if (status === 429) return "OpenAI 요청이 너무 잦아요. 잠시 뒤 다시 보내 주세요";
  if (status === 400) {
    let msg = "";
    try { msg = String(asRecord(asRecord(JSON.parse(body))?.error)?.message ?? ""); } catch { /* 본문이 JSON 이 아니면 이유 없이 */ }
    msg = msg.replace(/sk-[A-Za-z0-9_-]{8,}/g, "…").replace(/\s+/g, " ").trim().slice(0, 200);
    return msg ? `OpenAI 가 요청을 받지 않았어요: ${msg}` : undefined;
  }
  if (status >= 500) return "OpenAI 가 지금 답하지 못했어요. 잠시 뒤 다시 보내 주세요";
  return undefined;
}

export async function openaiJson(
  cfg: Pick<Config, "brain" | "models">, prompt: string, schema: unknown,
  opts: { system?: string; model?: string; blocks?: ContentBlock[]; fetch?: FetchLike; env?: NodeJS.ProcessEnv; sleep?: (ms: number) => Promise<void>; signal?: AbortSignal } & ApiOpts = {},
): Promise<unknown> {
  const env = opts.env ?? process.env;
  const key = openaiKey(cfg, env);
  if (!key) throw new Error(MISSING_OPENAI_KEY);
  const model = resolveHttpModel("openai", cfg.models?.general, opts.model);
  const text = await chatCompletionsText({ url: OPENAI_URL, label: "OpenAI", provider: "openai", key, model, failText: openaiFailText, noRetry: openaiNoRetry, limit: openaiLimit, retry: { sleep: opts.sleep } }, prompt, schema, opts);
  markAuth("openai", key, false);
  return openaiUnstrict(parseModelJson(text, "OpenAI 응답에서 JSON을 읽지 못했어요."), schema);
}

// ---- Genspark ----
// 무료 플랜 키는 200 에 JSON 대신 안내문을 준다("Free-plan credits can't be used with the Genspark API / LLM proxy…").
// 출처: 2026-10 무료 키로 시험 · genspark-ai/genoffice 의 크레딧 안내 판정(genspark.ai/pricing, credit + exhausted/insufficient)
export function isGensparkCreditNotice(text: string): boolean {
  return /free-plan credits|credit_exhausted|genspark\.ai\/pricing|credits?\b[^.]{0,40}\b(exhausted|insufficient)|insufficient credits?/i.test(text);
}

// 고를 수 있는 모델은 GET /models 목록에 있는 것만(무료 키도 열린다). 키 지문마다 잠깐 기억한다(디스크에 쓰지 않는다)
export const GENSPARK_MODELS_TTL_MS = 10 * 60_000;
const gensparkModelCache = new Map<string, { ids: string[]; at: number }>();
export function resetGensparkModels() { gensparkModelCache.clear(); }

export async function gensparkModels(key: string, opts: { fetch?: FetchLike; now?: () => number; fresh?: boolean } = {}): Promise<string[]> {
  const now = (opts.now ?? Date.now)();
  const fp = fingerprint(key);
  const hit = gensparkModelCache.get(fp);
  if (hit && !opts.fresh && now - hit.at < GENSPARK_MODELS_TTL_MS) return hit.ids;
  const fetchImpl = opts.fetch ?? fetch;
  let res: Response;
  try {
    res = await fetchImpl(`${GENSPARK_URL}/models`, { method: "GET", headers: { Authorization: `Bearer ${key}` }, redirect: "error" });
  } catch {
    throw new Error("Genspark 모델 목록을 받지 못했어요. 인터넷 연결을 확인해 주세요.");
  }
  if (!res.ok) return readError(res, "Genspark 모델 목록을 받지 못했어요", { provider: "genspark", key });
  const data = asRecord(tryParse(await res.text()));
  const ids = (Array.isArray(data?.data) ? data!.data as unknown[] : [])
    .map((m) => asRecord(m)?.id)
    .filter((id): id is string => typeof id === "string" && !!id.trim());
  if (!ids.length) throw new Error("Genspark 모델 목록이 비어 있어요. 잠시 뒤 다시 해 주세요.");
  gensparkModelCache.set(fp, { ids, at: now });
  return ids;
}

// 기본 모델: 목록에 있는 것 중 claude-sonnet-5-5 → gpt-5.4-mini → 첫 번째(이름을 박아 두고 없는 모델로 보내지 않는다)
export const GENSPARK_PREFERRED = ["claude-sonnet-5-5", "gpt-5.4-mini"];
export function pickGensparkModel(ids: string[]): string {
  return GENSPARK_PREFERRED.find((m) => ids.includes(m)) ?? ids[0]!;
}

function gensparkFailText(status: number, body: string): string | undefined {
  if (status === 400 && /not allowed/i.test(body)) return "그 모델은 Genspark 에서 못 써요. 모델을 다시 골라 주세요";
  if (status === 422) {
    const errs = asRecord(tryParse(body))?.errors;
    console.warn(`[genspark] 요청 형식 오류(422): ${redactKeys(JSON.stringify(errs ?? null)).slice(0, 400)}`);
    return "Genspark 가 요청 형식을 받지 않았어요";
  }
  if (status === 429) return "Genspark 사용량 한도에 걸렸어요. 잠시 뒤 다시 보내 주세요";
  if (status >= 500) return "Genspark 가 지금 답하지 못했어요. 잠시 뒤 다시 보내 주세요";
  return undefined;
}
const redactKeys = (s: string) => s.replace(/\bgsk-[\w-]+/g, "***");

export async function gensparkJson(
  cfg: Pick<Config, "brain" | "models">, prompt: string, schema: unknown,
  opts: { system?: string; model?: string; blocks?: ContentBlock[]; fetch?: FetchLike; sleep?: (ms: number) => Promise<void>; env?: NodeJS.ProcessEnv; signal?: AbortSignal } & Pick<ApiOpts, "onUsage"> = {},
): Promise<unknown> {
  const env = opts.env ?? process.env;
  const key = gensparkKey(cfg, env);
  if (!key) throw new Error(MISSING_GENSPARK_KEY);
  const ids = await gensparkModels(key, { fetch: opts.fetch });
  // 모델: 따로 준 것 > models.general. Claude Code 기본 이름(DEFAULT_GENERAL_MODEL)이면 고른 게 아니라 기본값으로 본다
  const chosen = (opts.model ?? "").trim() || (cfg.models?.general ?? "").trim();
  const asked = chosen && chosen !== DEFAULT_GENERAL_MODEL ? chosen : "";
  if (asked && !ids.includes(asked)) throw new Error(`그 모델(${asked.slice(0, 60)})은 Genspark 에서 못 써요. 설정 › AI 에서 목록에 있는 모델을 골라 주세요.`);
  const model = asked || pickGensparkModel(ids);
  const text = await chatCompletionsText(
    { url: `${GENSPARK_URL}/chat/completions`, label: "Genspark", provider: "genspark", key, model, failText: gensparkFailText, limit: (st) => (st === 429 ? "rate" : undefined), retry: { sleep: opts.sleep } },
    prompt, schema, opts,
  );
  // 200 인데 JSON 이 아니고 요금 안내문이면 크레딧이 없는 것(무료 플랜)
  if (tryParse(text.trim()) === undefined && isGensparkCreditNotice(text)) {
    markCredit("genspark", key);
    throw new BrainCreditError(GENSPARK_NO_CREDIT);
  }
  markAuth("genspark", key, false);
  return openaiUnstrict(parseModelJson(text, "Genspark 응답에서 JSON을 읽지 못했어요."), schema);
}

export async function anthropicJson(
  cfg: Pick<Config, "brain" | "models">, prompt: string, schema: unknown,
  opts: { system?: string; model?: string; blocks?: ContentBlock[]; fetch?: FetchLike; env?: NodeJS.ProcessEnv; signal?: AbortSignal } & ApiOpts = {},
): Promise<unknown> {
  const env = opts.env ?? process.env;
  const key = anthropicKey(cfg, env);
  if (!key) throw new Error(MISSING_ANTHROPIC_KEY);
  const model = resolveAnthropicModel(cfg.models?.general, opts.model);
  const fetchImpl = opts.fetch ?? fetch;
  const tail = jsonTail(opts.tools);
  const first = { role: "user", content: opts.blocks?.length ? [{ type: "text", text: `${prompt}\n\n${tail}` }, ...opts.blocks] : `${prompt}\n\n${tail}` };
  const toolDefs = opts.tools?.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema }));
  const text = await toolLoop(opts.tools, async (hist, final): Promise<Turn> => {
    let res: Response;
    try {
      res = await fetchImpl(ANTHROPIC_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-api-key": key, "anthropic-version": ANTHROPIC_VERSION },
        signal: opts.signal,
        body: JSON.stringify({
          model,
          max_tokens: 16000,
          ...(opts.system ? { system: opts.system } : {}),
          messages: [first, ...hist],
          output_config: { format: { type: "json_schema", schema } },
          ...(toolDefs ? { tools: toolDefs, ...(final ? { tool_choice: { type: "none" } } : {}) } : {}),
        }),
      });
    } catch {
      throw new Error("Claude API 요청을 보내지 못했어요.");
    }
    // 429 = 분당 한도, 400 "credit balance is too low" = 크레딧 소진
    if (!res.ok) return readError(res, "Claude API 요청이 실패했어요", { provider: "anthropic", key }, undefined, (st, body) => st === 429 ? "rate" : st === 400 && /credit balance is too low/i.test(body) ? "exhausted" : undefined);
    markAuth("anthropic", key, false);
    const data = asRecord(parseModelJson(await res.text(), "Claude API 응답에서 JSON을 읽지 못했어요."));
    if (data?.stop_reason === "refusal") throw new Error("Claude 가 이 요청에는 답하지 않았어요.");
    const u = asRecord(data?.usage);
    opts.onUsage?.({ inTokens: Number(u?.input_tokens ?? 0) + Number(u?.cache_read_input_tokens ?? 0) + Number(u?.cache_creation_input_tokens ?? 0), outTokens: Number(u?.output_tokens ?? 0) });
    const content = Array.isArray(data?.content) ? data!.content as unknown[] : [];
    const text = content.map((b) => { const r = asRecord(b); return r?.type === "text" && typeof r.text === "string" ? r.text : ""; }).join("");
    const calls = content.flatMap((b) => { const r = asRecord(b); return r?.type === "tool_use" ? [{ id: String(r.id), name: String(r.name), args: r.input ?? {} }] : []; });
    return { text, calls, msgs: (rs) => [{ role: "assistant", content }, { role: "user", content: calls.map((c, i) => ({ type: "tool_result", tool_use_id: c.id, content: rs[i] })) }] };
  });
  return parseModelJson(text, "Claude API 응답에서 JSON을 읽지 못했어요.");
}

// PATH만 본다. codex 바이너리는 실행하지 않는다.
export function commandOnPath(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!/^[A-Za-z0-9._+-]+$/.test(name)) return false;
  if (process.platform === "win32") return !!findOnPath(name, env); // PATHEXT(.cmd 등)·Path 키
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    try {
      accessSync(join(dir, name), constants.X_OK);
      return true;
    } catch { /* 다음 디렉터리 */ }
  }
  return false;
}

function agentText(ev: Record<string, unknown>): string | undefined {
  const item = asRecord(ev.item);
  if (item && (item.type === "agent_message" || item.type === "message") && typeof item.text === "string") return item.text;
  if ((ev.type === "agent_message" || ev.type === "message") && typeof ev.text === "string") return ev.text;
  return undefined;
}

// 출처: https://developers.openai.com/codex/noninteractive — `codex exec --json`, 프롬프트 `-` 는 stdin.
// 플래그 세부는 CLI 버전에 따라 다를 수 있다. 테스트는 명령·인자 형태만 본다.
export function parseCodexStdout(stdout: string): unknown {
  const trimmed = stdout.trim();
  const whole = asRecord(tryParse(trimmed));
  if (whole && ("bubble" in whole || "reply_md" in whole || "reply" in whole)) return whole;
  let lastText: string | undefined;
  let lastObj: Record<string, unknown> | undefined;
  for (const line of trimmed.split("\n")) {
    const rec = asRecord(tryParse(line.trim()));
    if (!rec) continue;
    const text = agentText(rec);
    if (text) lastText = text;
    else if ("bubble" in rec || "reply_md" in rec || "reply" in rec) lastObj = rec;
  }
  if (lastText) return parseModelJson(lastText, "codex 출력에서 JSON을 읽지 못했어요.");
  if (lastObj) return lastObj;
  if (whole) return whole;
  return parseModelJson(trimmed, "codex 출력에서 JSON을 읽지 못했어요.");
}

// Windows: cmd.exe 를 죽여도 그 아래 codex 는 남는다 → taskkill /T 로 나무째
export function killTree(pid: number | undefined) {
  if (process.platform !== "win32" || !pid) return;
  try { spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => {}); } catch {}
}

export function defaultExecFile(file: string, args: readonly string[], opts: { input?: string; timeout?: number; cwd?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {}): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    // Windows: npm 이 깐 codex 는 codex.cmd → cmd.exe /d /s /c 로(인자는 고정 플래그뿐, 프롬프트는 stdin)
    const sp = spawnSpec(file, args);
    const child = spawn(sp.file, sp.args, { cwd: opts.cwd, env: opts.env, windowsHide: true, windowsVerbatimArguments: sp.verbatim, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => { killTree(child.pid); child.kill(); reject(new Error(`${file} 실행 시간이 초과됐어요.`)); }, opts.timeout ?? 120_000);
    const onAbort = () => { clearTimeout(timer); killTree(child.pid); child.kill(); reject(new Error("멈췄어요")); };
    if (opts.signal?.aborted) onAbort(); else opts.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    child.on("error", () => { clearTimeout(timer); opts.signal?.removeEventListener("abort", onAbort); reject(new Error(`${file} 실행이 실패했어요.`)); });
    child.on("close", (code) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      // stdout·stderr·종료 코드는 호출한 쪽이 쓴다(agy 의 AGY_ERROR, codex 의 한도 안내). 메시지 자체에는 넣지 않는다
      if (code !== 0) reject(Object.assign(new Error(`${file} 실행이 실패했어요.`), { code, stderr: Buffer.concat(err).toString("utf8"), stdout: Buffer.concat(out).toString("utf8") }));
      else resolve({ stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
    });
    child.stdin.on("error", () => {}); // 정지·시간 초과로 자식을 먼저 죽이면 stdin 쓰기가 EPIPE — 결과는 위의 close(종료 코드)가 정한다
    child.stdin.end(opts.input ?? "");
  });
}

// codex exec 인자. 사용자 Codex 설정(~/.codex/config.toml — MCP 서버·플러그인)은 읽지 않는다(--ignore-user-config, 로그인은 그대로).
// 그 MCP 엔 승인 없이 도는 쓰기 도구(메일 보내기 등)가 섞여 있어 붙이지 않는다. 채팅엔 커넥터의 서버를 데몬 문지기로만 붙인다(cli-mcp.ts).
// 셸은 읽기 전용 샌드박스, 세션 파일은 남기지 않는다(--ephemeral).
export const CODEX_ARGS = ["exec", "--skip-git-repo-check", "--json", "--sandbox", "read-only", "--ephemeral", "--ignore-user-config", "-"] as const;
export const CODEX_TIMEOUT_MS = 120_000;

export type CodexUsage = { inTokens: number; outTokens: number };

// 사용량·한도 문구. 출처 확인 못 함: Codex 는 "You've hit your usage limit …"(usage_limit_reached)를 낸다고 알려져 있으나 이 저장소엔 실제 출력 표본이 없어
// 한도를 뜻하는 문구만 본다(그냥 quota·insufficient 는 "disk quota exceeded"·"insufficient permissions" 에도 걸려 빼고, 구글·OpenAI 의 한도 문구 꼴로).
// 분당 한도(rate limit 만 있고 usage limit 아님)는 rate, 나머지는 exhausted
const LIMIT_TEXT = /usage[ _]limit|rate[ _]limit|insufficient_quota|quota exceeded for|exceeded your current quota|resource[ _]exhausted|out of (?:usage|credits)|too many requests/i;
export function limitKindOf(text: string): LimitKind | undefined {
  if (!LIMIT_TEXT.test(text)) return undefined;
  return /rate[ _]limit|too many requests/i.test(text) && !/usage[ _]limit|quota|insufficient|exhausted/i.test(text) ? "rate" : "exhausted";
}

// codex exec --json 의 실패 이벤트(error·turn.failed)의 글 + stderr 에서 한도 문구 찾기(agent_message 는 안 본다 — 답 글에 우연히 들어 있을 수 있다)
export function codexLimit(stdout: string, stderr: string): LimitKind | undefined {
  const msgs: string[] = [stderr];
  for (const line of stdout.split("\n")) {
    const rec = asRecord(tryParse(line.trim()));
    if (rec?.type === "error") msgs.push(String(rec.message ?? ""));
    if (rec?.type === "turn.failed") msgs.push(String(asRecord(rec.error)?.message ?? ""));
  }
  return limitKindOf(msgs.join("\n"));
}

// turn.completed 의 usage(있으면). 없으면 0
export function parseCodexUsage(stdout: string): CodexUsage {
  let inTokens = 0, outTokens = 0;
  for (const line of stdout.split("\n")) {
    const rec = asRecord(tryParse(line.trim()));
    const u = rec?.type === "turn.completed" ? asRecord(rec.usage) : undefined;
    if (!u) continue;
    inTokens += Number(u.input_tokens ?? 0) || 0;
    outTokens += (Number(u.output_tokens ?? 0) || 0) + (Number(u.reasoning_output_tokens ?? 0) || 0);
  }
  return { inTokens, outTokens };
}

// 데몬이 연 맥락 도구 MCP 주소(mcp-http.ts). main 이 버스를 연 뒤 넣는다. 없으면 CLI 뇌는 도구 없이 답한다
let cliMcp: string | undefined;
export const setCliMcpUrl = (url: string | undefined) => { cliMcp = url; };

// CLI 뇌(codex·agy)에 넘기는 글: 글 첨부는 그대로, 그림·PDF 는 못 본다고 적는다(본 척하지 않게)
// guide: 도구를 붙인 실행(채팅)이면 도구 안내(cliToolGuide), 없으면 도구를 부르지 말라고
function cliParts(prompt: string, opts: { blocks?: ContentBlock[]; system?: string }, who: string, schemaBelow: boolean, guide?: string): string[] {
  const att = (opts.blocks ?? []).map((b) => (b.type === "text" ? b.text : `[첨부 ${b.type === "document" ? b.title ?? "PDF" : "그림"} — 이 AI 연결(${who})로는 그림·PDF 내용을 받지 못했다. 내용을 봤다고 하지 말고 그렇다고 말하라]`));
  const end = `${schemaBelow ? "아래 " : ""}JSON 스키마에 맞는 객체 하나만 답하라.`;
  return [opts.system ?? "", prompt, ...att, guide ? `${guide}\n${end}` : `도구를 부르지 말고 코드도 고치지 마라. ${end}`];
}

// mcp: 맥락 도구를 붙인다(채팅처럼 사용자에게 바로 답하는 실행만 — 뒤에서 하는 정리는 도구 없이 빨리)
// servers: mcp 일 때 함께 붙일 사용자 MCP 연결(cli-mcp.ts cliMcpServers). gate: 그 부르기를 판정할 승인 브로커(brain.ts) — 없으면 안 붙인다
// model: codex 의 -m(사용자가 고른 모델, chosenModel). 없으면 codex 자체 기본
export type CodexOpts = { model?: string; blocks?: ContentBlock[]; system?: string; execFile?: ExecFileLike; commandExists?: (name: string) => boolean; timeoutMs?: number; mcp?: boolean; servers?: CliMcpServer[]; gate?: GateDecide; signal?: AbortSignal };

// codex exec 한 번 → 마지막 답의 JSON + 토큰 수. 실패는 짧은 한국어(출력 본문은 넣지 않는다)
export async function codexExec(prompt: string, schema: unknown, opts: CodexOpts = {}): Promise<{ out: unknown; usage: CodexUsage }> {
  const exists = opts.commandExists ?? ((name: string) => commandOnPath(name));
  if (!exists("codex")) throw new Error(MISSING_CODEX);
  const exec = opts.execFile ?? defaultExecFile;
  const mcp = opts.mcp ? cliMcp : undefined;
  // 사용자 Codex 설정은 여전히 안 읽고(--ignore-user-config) 우사기 도구 서버와, 데몬 문지기를 거치는 커넥터의 사용자 MCP 를 -c 로 붙인다
  const user = mcp && opts.gate ? opts.servers ?? [] : [];
  const gate = user.length ? openGate(user, opts.gate!) : undefined;
  const input = [...cliParts(prompt, opts, "Codex", true, mcp ? cliToolGuide(connectorGuide(user, "", true)) : undefined), JSON.stringify(schema)].filter(Boolean).join("\n\n");
  // agent_start(백그라운드 에이전트)는 읽기 전용 표시가 없어 codex exec(승인 정책 never)가 바로 거절한다 → 이 도구만 승인. 채팅 실행 열쇠가 없으면 데몬이 거절한다(mcp-http.ts)
  const args = [...CODEX_ARGS.slice(0, -1), ...(opts.model ? ["-m", opts.model] : []),
    ...(mcp ? ["-c", `mcp_servers.${MCP_NAME}.url="${mcp}"`, "-c", `mcp_servers.${MCP_NAME}.tools.agent_start.approval_mode="approve"`, ...(gate ? codexMcpArgs(user, `${mcp}/${gate.key}`) : [])] : []), "-"];
  // shortcut: 승인 카드 한 장(10분)까지 기다릴 만큼 늘린다. 한 답에서 카드 여러 장을 오래 두면 끝까지 못 기다린다 — 그런 일이 잦으면 대기 중엔 시계를 멈춘다
  const timeout = opts.timeoutMs ?? (gate ? CODEX_TIMEOUT_MS + PERMISSION_TTL_MS : CODEX_TIMEOUT_MS);
  let stdout = "";
  try {
    stdout = (await exec("codex", args, { input, timeout, cwd: tmpdir(), signal: opts.signal })).stdout;
  } catch (e) {
    const err = e as { message?: string; stdout?: string; stderr?: string };
    if (err?.message === "멈췄어요") throw e;
    if (/초과/.test(String(err?.message ?? ""))) throw new Error("codex 실행 시간이 초과됐어요.");
    const kind = codexLimit(String(err?.stdout ?? ""), String(err?.stderr ?? ""));
    if (kind) throw new BrainLimitError("Codex 사용량 한도에 걸렸어요", "codex", kind);
    throw new Error("codex 실행이 실패했어요.");
  } finally {
    gate?.close(); // 열쇠를 지우고, 기다리던 카드는 취소, 띄운 서버는 닫는다
  }
  return { out: parseCodexStdout(stdout), usage: parseCodexUsage(stdout) };
}

export async function codexJson(prompt: string, schema: unknown, opts: CodexOpts = {}): Promise<unknown> {
  return (await codexExec(prompt, schema, opts)).out;
}

// ---- Antigravity CLI (agy) ----
// agy -p "<글>" --output-format json --sandbox [--model <id>]. 프롬프트는 argv 로만 받는다(`-p -` 는 stdin 이 아니다).
// 답 형식은 글 안의 지시문 + 스키마로 알린다. --json-schema 를 붙이면 agy 가 턴을 두 번 돌아(측정: 입력 토큰 2배, 3.4초 느림) 답이 형식에 안 맞을 때만 붙여 한 번 더 부른다.
// --mode plan 은 요청을 무시하고 계획을 제안하니 쓰지 않는다. agy 는 cwd 를 작업공간으로 색인하므로 레포가 아닌 데몬 brain 폴더에서 돈다.
export const AGY_TIMEOUT_MS = 120_000;
export const AGY_PROMPT_MAX_BYTES = 400_000; // macOS ARG_MAX 1MiB(환경변수 포함) 아래로 넉넉히
export const AGY_FAILED = "agy 실행이 실패했어요. 터미널에서 agy models 로 로그인돼 있는지 확인해 주세요.";

export function agyArgs(prompt: string, schema?: unknown, model?: string): string[] {
  return ["-p", prompt, "--output-format", "json", "--sandbox", ...(schema === undefined ? [] : ["--json-schema", JSON.stringify(schema)]), ...(model ? ["--model", model] : [])];
}

// stdout 은 JSON 객체 하나. --json-schema 면 structured_output 이 답이고 response 는 군더더기 글
export function parseAgyStdout(stdout: string): { out: unknown; usage: CodexUsage } {
  const whole = asRecord(tryParse(stdout.trim()));
  if (!whole) throw new Error("agy 출력에서 JSON을 읽지 못했어요.");
  if (whole.status !== undefined && whole.status !== "SUCCESS") throw new Error(`agy 가 답하지 못했어요(${String(whole.status).slice(0, 40)}).`);
  const u = asRecord(whole.usage);
  const usage = { inTokens: Number(u?.input_tokens ?? 0) || 0, outTokens: (Number(u?.output_tokens ?? 0) || 0) + (Number(u?.thinking_tokens ?? 0) || 0) };
  if (whole.structured_output !== undefined && whole.structured_output !== null) return { out: whole.structured_output, usage };
  if (typeof whole.response !== "string") throw new Error("agy 출력에서 JSON을 읽지 못했어요.");
  return { out: parseModelJson(whole.response, "agy 출력에서 JSON을 읽지 못했어요."), usage };
}

// 모델 실패는 종료 코드 3 + stderr 의 AGY_ERROR 줄
function agyFailure(e: unknown): Error {
  const err = e as { message?: string; code?: number; stderr?: string };
  if (err?.message === "멈췄어요") return err as Error;
  if (/초과/.test(String(err?.message ?? ""))) return new Error("agy 실행 시간이 초과됐어요.");
  const line = String(err?.stderr ?? "").split("\n").find((l) => l.includes("AGY_ERROR"));
  if (!line) return new Error(AGY_FAILED);
  const why = line.replace(/^.*AGY_ERROR:?\s*/, "").trim().slice(0, 200);
  const text = `agy 모델 호출이 실패했어요(${why}).`;
  const kind = limitKindOf(why);
  return kind ? new BrainLimitError(text, "agy", kind) : new Error(text);
}

// 사용자가 고른 CLI 뇌(agy·codex) 모델 이름(models.general). 고르지 않은 기본값(Claude 기본 모델 이름)이면 undefined
export function chosenModel(cfg: Pick<Config, "models"> | undefined, override?: string): string | undefined {
  const m = (override ?? "").trim() || (cfg?.models?.general ?? "").trim();
  return m && m !== DEFAULT_GENERAL_MODEL ? m : undefined;
}

// Codex 에 넘길 모델: 고른 모델 중 Claude 이름(models.light 기본값, Claude Code 에서 넘어온 설정)은 Codex 가 거절하니 뺀다
export const codexModel = (cfg: Pick<Config, "models"> | undefined, override?: string) => { const m = chosenModel(cfg, override); return m && !/^claude-/.test(m) ? m : undefined; };

export type AgyOpts = CodexOpts & { model?: string; quick?: boolean; warm?: AgyWarm };

// 말 걸기용 예비 agy(agy-warm.ts). 키 = 모델 + MCP 켬/끔 + 붙인 서버(agy 는 시작할 때 MCP 설정을 읽는다)
const warmKey = (model: string, mcp: boolean, servers: CliMcpServer[]) => JSON.stringify([model, mcp, mcp ? servers : []]);
const agyStreamArgs = (model: string) => ["-p", "", "--input-format", "stream-json", "--output-format", "stream-json", "--sandbox", "--model", model];
export const agyWarm = createAgyWarm({
  spawn(args, cwd) {
    const sp = spawnSpec("agy", args);
    const child = spawn(sp.file, sp.args, { cwd, windowsHide: true, windowsVerbatimArguments: sp.verbatim, stdio: ["pipe", "pipe", "pipe"] });
    const kill = child.kill.bind(child);
    child.kill = (sig) => { killTree(child.pid); return kill(sig); };
    return child;
  },
});

// 입력창이 열릴 때: 말 걸기가 쓸 agy(빠른 대화 모델, 채팅이라 MCP 켬)를 하나 미리 띄운다. 뇌가 agy 인지는 부르는 쪽이 본다
export function agyPrewarm(cfg: Pick<Config, "models">, servers: CliMcpServer[], warm: AgyWarm = agyWarm): boolean {
  if (!commandOnPath("agy")) return false;
  const model = chosenModel(cfg, cfg.models.quick) ?? AGY_QUICK_MODEL;
  const dir = join(HOME_DIR, "brain");
  mkdirSync(dir, { recursive: true });
  const mcp = !!(cliMcp && agyMcpReady(cliMcp, servers));
  warm.prewarm(warmKey(model, mcp, servers), agyStreamArgs(model), dir);
  return true;
}

// 모델을 고르지 않았을 때 우사기가 agy 에 주는 기본: 말 걸기(quick)는 Flash Low, 채팅·브리핑·뒤 작업은 Flash Medium.
// agy 자체 기본(Gemini 4 Argon Medium, 모델 4~11초)보다 빠르고 사용량이 적다(측정: .plans/measurements/latency-20261017, 사용자 결정 2026-10-17)
export const AGY_QUICK_MODEL = "gemini-3.8-flash-low";
export const AGY_DEFAULT_MODEL = "gemini-3.8-flash-medium";

// agy 한 번: 고른 모델이 있으면 그 모델, 없으면 우사기 기본 모델. 그 이름이 agy 목록에서 없어졌을 때만 agy 자체 기본으로 한 번 더(한도·인증 오류는 자동 전환이 받는다)
export async function agyRun(cfg: Pick<Config, "models">, prompt: string, schema: unknown, opts: AgyOpts & { quick?: boolean } = {}): Promise<{ out: unknown; usage: CodexUsage }> {
  const chosen = chosenModel(cfg, opts.model);
  if (chosen) return agyExec(prompt, schema, { ...opts, model: chosen });
  try {
    return await agyExec(prompt, schema, { ...opts, model: opts.quick ? AGY_QUICK_MODEL : AGY_DEFAULT_MODEL });
  } catch (e) {
    if (e instanceof BrainLimitError || e instanceof BrainAuthError || !/model/i.test(String((e as Error)?.message))) throw e;
    return agyExec(prompt, schema, { ...opts, model: undefined });
  }
}

// agy 는 실행마다 MCP 를 넘길 수 없어 전역 설정에 넣는다(mcp-http.ts ensureAgyMcp). 못 넣으면 도구 없이(한 번만 알림)
let agyMcpWarned = false;
let agyMcpHome: string | undefined; // 테스트가 가짜 홈으로 바꾼다
export const setAgyMcpHome = (h: string | undefined) => { agyMcpHome = h; };
function agyMcpReady(url: string, servers: CliMcpServer[]): boolean {
  try {
    const changed = ensureAgyMcp(url, agyMcpHome, servers);
    if (changed.length) console.log(`[agy] 우사기 도구(MCP)를 agy 설정에 넣었어요: ${changed.join(", ")}`);
    return true;
  } catch (e: any) {
    if (!agyMcpWarned) console.warn(`[agy] ${e?.message ?? e} — agy 채팅은 도구 없이 답해요`);
    agyMcpWarned = true;
    return false;
  }
}

// 이 CLI 뇌(codex·agy)의 채팅에 우사기 맥락 도구(MCP)가 실제로 붙는가 — chat.ts 가 큰 맥락 대신 작은 머리말을 보낼지 정한다. agy 는 설정 파일에 넣는 데 성공해야 한다
export function cliMcpReady(provider: string, servers: CliMcpServer[]): boolean {
  if (!cliMcp) return false;
  return provider === "codex" || (provider === "agy" && agyMcpReady(cliMcp, servers));
}

// agy 에 보낼 글. 앞쪽은 잘 안 바뀌는 것(시스템·도구 안내·형식·스키마), 뒤쪽이 이번 프롬프트와 첨부 — 프롬프트 캐시에 맞게
export function agyInput(prompt: string, schema: unknown, opts: AgyOpts, mcp: boolean | string | undefined): string {
  const [system, ...rest] = cliParts(prompt, opts, "Antigravity", false, mcp ? cliToolGuide(connectorGuide(opts.servers ?? [], AGY_PREFIX)) : undefined);
  const tail = rest.pop()!;
  const format = `답은 아래 JSON 스키마에 맞는 JSON 객체 하나만 쓴다(코드 블록·다른 글 없이)\n${JSON.stringify(schema)}`;
  const input = [system, tail, format, ...rest].filter(Boolean).join("\n\n");
  if (Buffer.byteLength(input) > AGY_PROMPT_MAX_BYTES) throw new Error("agy 에 보낼 글이 너무 길어요. 대화나 맥락을 줄여서 다시 시도해 주세요.");
  return input;
}

// 지시문만으로 받은 답이 스키마의 최상위 required 키를 다 갖췄는지(JSON 객체인지)
function agyShapeOk(out: unknown, schema: unknown): boolean {
  const o = asRecord(out);
  if (!o) return false;
  const req = (schema as { required?: unknown } | null)?.required;
  return !Array.isArray(req) || req.every((k) => k in o);
}

// agy 한 번 → 답 JSON + 토큰 수. 실패는 짧은 한국어
// 스키마 없이 부르고, 답이 JSON 으로 안 읽히거나 required 키가 빠지면 --json-schema 를 붙여 한 번만 더(한도·인증·시간 초과는 다시 부르지 않는다)
export async function agyExec(prompt: string, schema: unknown, opts: AgyOpts = {}): Promise<{ out: unknown; usage: CodexUsage }> {
  const exists = opts.commandExists ?? ((name: string) => commandOnPath(name));
  if (!exists("agy")) throw new Error(MISSING_AGY);
  const mcp = opts.mcp && cliMcp && agyMcpReady(cliMcp, opts.servers ?? []);
  const input = agyInput(prompt, schema, opts, mcp);
  const dir = join(HOME_DIR, "brain");
  if (!opts.execFile) mkdirSync(dir, { recursive: true });
  const timeout = opts.timeoutMs ?? AGY_TIMEOUT_MS;
  const run = async (withSchema: boolean) => {
    try {
      return (await (opts.execFile ?? defaultExecFile)("agy", agyArgs(input, withSchema ? schema : undefined, opts.model), { timeout, cwd: dir, signal: opts.signal })).stdout;
    } catch (e) {
      throw agyFailure(e);
    }
  };
  // 말 걸기(quick)는 입력창을 열 때 미리 띄운 예비가 있으면 그것으로 한 턴. 끝나면(성공·실패) 다음 예비를 다시 띄운다. 가짜 execFile 을 넘긴 시험은 warm 을 직접 넘길 때만 쓴다
  const warm = opts.quick && opts.model ? opts.warm ?? (opts.execFile ? undefined : agyWarm) : undefined;
  const key = warm && warmKey(opts.model!, !!mcp, opts.servers ?? []);
  const spare = warm && key ? warm.take(key) : undefined;
  let first: string;
  if (spare) {
    try {
      first = JSON.stringify(await warm!.runTurn(spare, input, timeout, opts.signal));
    } catch (e) {
      throw agyFailure(e);
    } finally {
      warm!.prewarm(key!, agyStreamArgs(opts.model!), dir);
    }
  } else {
    first = await run(false);
    if (warm) warm.prewarm(key!, agyStreamArgs(opts.model!), dir);
  }
  let r: { out: unknown; usage: CodexUsage } | undefined;
  try { r = parseAgyStdout(first); } catch { /* 아래에서 스키마로 한 번 더 */ }
  if (r && agyShapeOk(r.out, schema)) return r;
  console.log("[agy] 지시문만으로는 답 형식이 맞지 않아 --json-schema 로 한 번 더 불러요");
  return parseAgyStdout(await run(true));
}

export async function remoteJson(
  provider: Extract<BrainProvider, "gemini" | "openai" | "anthropic" | "genspark" | "codex" | "agy">,
  cfg: Pick<Config, "brain" | "models">, prompt: string, schema: unknown,
  opts: { system?: string; model?: string; quick?: boolean; blocks?: ContentBlock[]; mcp?: boolean; servers?: CliMcpServer[]; gate?: GateDecide } & ApiOpts & ProviderDeps = {},
): Promise<unknown> {
  if (provider === "gemini") return geminiJson(cfg, prompt, schema, opts);
  if (provider === "openai") return openaiJson(cfg, prompt, schema, opts);
  if (provider === "anthropic") return anthropicJson(cfg, prompt, schema, opts);
  if (provider === "genspark") return gensparkJson(cfg, prompt, schema, opts);
  if (provider === "agy") return (await agyRun(cfg, prompt, schema, opts)).out;
  return codexJson(prompt, schema, { ...opts, model: codexModel(cfg, opts.model) });
}
