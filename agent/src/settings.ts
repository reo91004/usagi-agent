// 설정 화면(데스크톱 패널)이 바꾸는 것: 모델 네 개(빠른 대화·패널 채팅·코딩·경량)·브리핑에서 뺄 출처·고정 문구(phrases.ts)·
// 자동 머지 레포(auto-merge.ts — 채팅 말로도 고친다: Settings.autoMergeOp).
// GET /settings 로 보여 주고, PUT /settings 로 메모리의 cfg 를 바로 바꾸고(데몬 재시작 불필요) ~/.cy-agent/config.json 에 합쳐 쓴다.
// config.json 의 다른 키(토큰·repoRoots…)는 그대로 둔다. 쓰기는 임시 파일 → rename(원자적). 파일이 깨져 있으면 덮어쓰지 않는다.
import { todayReminderOf, validateTodayReminder, type TodayReminder } from "./daily-plan.ts";
import { calendarAlertOf, validateCalendarAlert, type CalendarAlertConfig } from "./calendar-alert.ts";
import { IMPORTANT_DAYS, importantDaysOf } from "./eventkit.ts";
import { readFileSync, renameSync, writeFileSync, mkdirSync, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isAbsolute } from "node:path";
import { resetBrainCooldowns } from "./brain-fallback.ts";
import { agyWarm } from "./providers.ts";
import { BRAIN_PROVIDERS, DEFAULT_GENERAL_MODEL, HOME_DIR, configErrorText, tineGraphOf, type BrainFallback, type BrainProvider, type Config } from "./config.ts";
import { modelLabel } from "./models.ts";
import { gskLoginKey } from "./providers.ts";
import { AUTO_MERGE_MAX, inAutoMerge, normSlug } from "./auto-merge.ts";
import { STEP_HEAD } from "./briefing-sources.ts";
import { PHRASES, defaultLines, phraseDef, phraseLines, setPhrases, unknownVars } from "./phrases.ts";
import { okJobDir, okJobHost } from "./jobs.ts";
import { CAPABILITIES, MODES, PRESETS, resolveConnectors, type Capability, type Connectors } from "./connectors.ts";
import { registeredMcpServerNames } from "./mcp.ts";
import { characterOptions, isCharacterId, setCharacter, DEFAULT_CHARACTER, type CharacterId } from "./characters.ts";

export const MODEL_ROLES = ["quick", "general", "code", "light"] as const;
export type ModelRole = (typeof MODEL_ROLES)[number];
// 역할 → 환경변수(설정되어 있으면 재시작 때 env 가 이긴다 — 화면에 알린다)
export const MODEL_ENV: Record<ModelRole, string> = {
  quick: "CY_AGENT_MODEL_QUICK", general: "CY_AGENT_MODEL_GENERAL", code: "CY_AGENT_MODEL_CODE", light: "CY_AGENT_MODEL_LIGHT",
};
export const MODEL_ROLE_LABEL: Record<ModelRole, string> = {
  quick: "빠른 대화(캐릭터 더블클릭)", general: "패널 채팅 기본", code: "코드 작업", light: "경량(수집·제목)",
};
// 앱이 모델 선택에서 내주는 것(기본 세 모델) + 지금 설정된 것. 그 밖의 이름은 받지 않는다
export const DEFAULT_MODELS = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"];
export const DEFAULT_QUICK = "claude-sonnet-5-5"; // config.ts 의 models.quick 기본값과 같다

// 브리핑 출처: id 는 config.json briefing.exclude 에 들어가는 값
// (커넥터 기능 calendar·mail·issues — briefing-sources.ts STEP_HEAD 로 지시 줄을 알아본다. Slack 은 보지 않는다)
export const BRIEFING_SOURCES = [
  { id: "mail", label: "메일" },
  { id: "calendar", label: "일정" },
  { id: "issues", label: "이슈" },
] as const;
export type BriefingSource = (typeof BRIEFING_SOURCES)[number]["id"];
const SOURCE_IDS = new Set<string>(BRIEFING_SOURCES.map((s) => s.id));

export function modelOptions(cfg: Pick<Config, "models">): { id: string; label: string }[] {
  const ids = [...DEFAULT_MODELS];
  for (const r of MODEL_ROLES) { const id = cfg.models[r]; if (id && !ids.includes(id)) ids.push(id); }
  return ids.map((id) => ({ id, label: modelLabel(id) }));
}

export type SettingsView = {
  models: Record<ModelRole, string>;
  modelRoles: { role: ModelRole; label: string }[];
  modelOptions: { id: string; label: string }[];
  envLocked: ModelRole[]; // 환경변수가 정한 역할 — 지금은 바뀌지만 데몬을 다시 켜면 env 값으로 돌아간다
  briefing: { exclude: BriefingSource[]; sources: { id: BriefingSource; label: string }[] };
  // 고정 문구: value = 고친 줄들(없으면 null = 기본값을 씀). vars = 쓸 수 있는 자리표시({title}…)
  phrases: PhraseView[];
  autoMerge: string[]; // ✓ 없이 머지까지 하는 레포(owner/name)
  todayReminder: TodayReminder; // 오늘 할 일 알림(auto: 아침 + N시간마다·지정 시각 / off)
  calendarAlert: CalendarAlertConfig; // 일정 알림: 몇 분 전에 알릴지([] = 끔)
  importantDays: number; // 중요 일정 D-day 를 며칠 앞까지(IMPORTANT_DAYS 중 하나)
  // 뇌: 키는 절대 내보내지 않는다 — 있나 없나만
  brain: { provider: BrainProvider; model: string; fallback: BrainFallback[]; keys: Record<BrainKey, boolean> };
  // 캐릭터(characters.ts): 그림·영상·말투·고정 문구 기본값이 바뀐다
  character: CharacterId;
  characters: { id: CharacterId; name: string; custom?: boolean }[];
  user: { name?: string; aliases: string[] };
  gitAuthor: { name: string; email: string }; // 설정 > env > `git config` 로 정해진 값(데몬이 시작 때 한 번 읽어 둔 것)
  tineGraph: string | null; // 연구 노트를 쓰는 Tine(Logseq) 그래프 폴더
  allowMcp: string[]; // 채팅이 써도 되는 MCP 서버(커넥터 서버는 따로 허용)
  mcpServers: string[]; // Claude Code 에 등록된 MCP 서버 이름(~/.claude.json)
  // 기능마다 데이터 원천(바뀐 연결은 데몬이 다시 켜져야 적용 — 변경 응답의 note 로 알린다) + 캘린더 ICS 의 시간대·내 이메일
  connectors: Record<Capability, { mode: string; server?: string }>;
  calendar: { timeZone: string; email: string } | null;
  repoRoots: string[];
  // 설치 마법사를 마쳤나 · 이 맥의 Claude Code·Codex 작업 기록을 읽나(onboarding.ts)
  onboarded: boolean;
  readSessions: boolean;
  notionWrite: boolean | null; // 노션에 연구 기록 쓰기(null = config.json 에 notion 토큰·records 가 없음)
  slackMuted: string[];
  // 실험 서버(ssh): GPU·tmux·작업 결과 보기 / 작업 기록 받기 / 서버별 결과 폴더(공용 계정이면 <내 폴더>/.usagi-agent/jobs)
  sshHosts: string[];
  sessionHosts: string[];
  jobDirs: Record<string, string>;
  configPath: string;
};
export type BrainKey = "gemini" | "openai" | "anthropic" | "genspark";
const BRAIN_KEY_FIELD: Record<BrainKey, "geminiApiKey" | "openaiApiKey" | "anthropicApiKey" | "gensparkApiKey"> = { gemini: "geminiApiKey", openai: "openaiApiKey", anthropic: "anthropicApiKey", genspark: "gensparkApiKey" };
// 뇌 바꾸기: provider · 키(null = 지우기) · model(null = 기본으로). 바로 반영(데몬 재시작 불필요)
// fallback: 첫 뇌 다음 순서 통째로([] = 비움). 첫 뇌와 같은 것은 합칠 때 뺀다
export type BrainPatch = { provider?: BrainProvider; keys?: Partial<Record<BrainKey, string | null>>; model?: string | null; fallback?: BrainFallback[] };
export type PhraseView = { key: string; group: string; label: string; vars: string[]; default: string[]; value: string[] | null };

// phrases: 키 → 줄들(고침) | null(기본값으로)
// autoMerge: 목록 통째로(빼기 = 그것만 뺀 목록)
export type SettingsPatch = {
  models?: Partial<Record<ModelRole, string>>; briefing?: { exclude?: string[] }; phrases?: Record<string, string[] | null>; autoMerge?: string[];
  brain?: BrainPatch; user?: { name?: string | null; aliases?: string[] }; repoRoots?: string[]; todayReminder?: TodayReminder;
  onboarded?: boolean; readSessions?: boolean; notionWrite?: boolean;
  calendarAlert?: CalendarAlertConfig;
  importantDays?: number;
  character?: CharacterId;
  directiveFrom?: string[];
  slackMuted?: string[];
  gitAuthor?: { name?: string; email?: string };
  tineGraph?: string | null; allowMcp?: string[];
  connectors?: Partial<Record<Capability, { mode: "mcp"; server: string; preset?: string } | { timeZone?: string; email?: string | null }>>;
  sshHosts?: string[]; sessionHosts?: string[]; jobDirs?: Record<string, string>; // 목록·맵 통째로
};
const MODEL_ID = /^[A-Za-z0-9._:/-]{1,100}$/;
export type PutResult = { ok: true; settings: SettingsView; applied: "live"; restartNeeded: false; note?: string } | { ok: false; status: 400 | 409 | 500; error: string };

export class SettingsError extends Error {}
// config.json 이 깨져 있어 합쳐 쓸 수 없음 → PUT /settings 409(사람이 읽을 한 줄)
export class ConfigFileError extends Error {}

// 본문 검증: 모르는 키·모르는 모델·모르는 출처는 400
export function validatePatch(body: unknown, cfg: Pick<Config, "models">): SettingsPatch {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new SettingsError("json object required");
  const b = body as Record<string, unknown>;
  for (const k of Object.keys(b)) if (!["models", "briefing", "phrases", "autoMerge", "brain", "user", "repoRoots", "todayReminder", "onboarded", "readSessions", "notionWrite", "calendarAlert", "importantDays", "character", "directiveFrom", "slackMuted", "sshHosts", "sessionHosts", "jobDirs", "gitAuthor", "tineGraph", "allowMcp", "connectors"].includes(k)) throw new SettingsError(`unknown key: ${k}`);
  const out: SettingsPatch = {};
  if (b.directiveFrom !== undefined) {
    if (!Array.isArray(b.directiveFrom) || b.directiveFrom.length > 20 || !b.directiveFrom.every((x) => typeof x === "string" && /^[UW][A-Z0-9]{2,20}$/.test(x))) throw new SettingsError("directiveFrom: Slack 사용자 id(U…) 목록, 20개까지");
    out.directiveFrom = [...new Set(b.directiveFrom as string[])];
  }
  if (b.slackMuted !== undefined) {
    if (!Array.isArray(b.slackMuted) || b.slackMuted.length > 2000 || !b.slackMuted.every((x) => typeof x === "string" && /^[CDG][A-Z0-9]{2,20}$/.test(x))) throw new SettingsError("slackMuted: Slack 채널·DM id(C… D… G…) 목록, 2000개까지");
    out.slackMuted = [...new Set(b.slackMuted as string[])];
  }
  for (const k of ["sshHosts", "sessionHosts"] as const) {
    if (b[k] === undefined) continue;
    if (!Array.isArray(b[k]) || (b[k] as unknown[]).length > 50 || !(b[k] as unknown[]).every(okJobHost)) throw new SettingsError(`${k}: ssh 별칭(~/.ssh/config 의 Host) 목록, 50개까지`);
    out[k] = [...new Set(b[k] as string[])];
  }
  if (b.jobDirs !== undefined) {
    const e = b.jobDirs && typeof b.jobDirs === "object" && !Array.isArray(b.jobDirs) ? Object.entries(b.jobDirs) : null;
    if (!e || e.length > 50 || !e.every(([h, d]) => okJobHost(h) && okJobDir(d))) throw new SettingsError("jobDirs: { 서버: \"~/폴더/.usagi-agent/jobs\" } 모양");
    out.jobDirs = Object.fromEntries(e) as Record<string, string>;
  }
  if (b.allowMcp !== undefined) {
    if (!Array.isArray(b.allowMcp) || b.allowMcp.length > 50 || !b.allowMcp.every(okMcpName)) throw new SettingsError("allowMcp: MCP 서버 이름 목록, 50개까지");
    out.allowMcp = [...new Set(b.allowMcp as string[])];
  }
  if (b.gitAuthor !== undefined) {
    const g = b.gitAuthor as Record<string, unknown>;
    if (!g || typeof g !== "object" || Array.isArray(g) || !Object.keys(g).length || Object.keys(g).some((k) => k !== "name" && k !== "email")) throw new SettingsError("gitAuthor must be { name, email }");
    const a: { name?: string; email?: string } = {};
    if (g.name !== undefined) {
      if (typeof g.name !== "string" || !g.name.trim() || g.name.length > 100 || /[\r\n<>]/.test(g.name)) throw new SettingsError("gitAuthor.name: 한 줄 이름, 100자까지");
      a.name = g.name.trim();
    }
    if (g.email !== undefined) {
      if (!okEmail(g.email)) throw new SettingsError("gitAuthor.email: 이메일 주소 모양이 아니에요");
      a.email = g.email.trim();
    }
    out.gitAuthor = a;
  }
  if (b.tineGraph !== undefined) {
    if (b.tineGraph === null || b.tineGraph === "") out.tineGraph = null;
    else {
      if (typeof b.tineGraph !== "string" || b.tineGraph.length > 500) throw new SettingsError("tineGraph: 폴더 경로");
      if (!tineGraphOf(b.tineGraph, [])) throw new SettingsError("tineGraph: Tine 그래프 폴더(logseq/config.edn 이 있는 곳)가 아니에요");
      out.tineGraph = b.tineGraph.trim();
    }
  }
  if (b.connectors !== undefined) out.connectors = validateConnectors(b.connectors);
  if (b.models !== undefined) {
    if (!b.models || typeof b.models !== "object" || Array.isArray(b.models)) throw new SettingsError("models must be an object");
    const allowed = new Set(modelOptions(cfg).map((o) => o.id));
    const m: Partial<Record<ModelRole, string>> = {};
    for (const [k, v] of Object.entries(b.models)) {
      if (!(MODEL_ROLES as readonly string[]).includes(k)) throw new SettingsError(`unknown model role: ${k}`);
      if (typeof v !== "string" || !allowed.has(v)) throw new SettingsError(`models.${k} must be one of the offered models`);
      m[k as ModelRole] = v;
    }
    out.models = m;
  }
  if (b.briefing !== undefined) {
    if (!b.briefing || typeof b.briefing !== "object" || Array.isArray(b.briefing)) throw new SettingsError("briefing must be an object");
    const br = b.briefing as Record<string, unknown>;
    for (const k of Object.keys(br)) if (k !== "exclude") throw new SettingsError(`unknown key: briefing.${k}`);
    if (br.exclude !== undefined) {
      if (!Array.isArray(br.exclude) || br.exclude.some((x) => typeof x !== "string" || !SOURCE_IDS.has(x))) throw new SettingsError("briefing.exclude must list known sources");
      out.briefing = { exclude: [...new Set(br.exclude as string[])] };
    }
  }
  if (b.phrases !== undefined) out.phrases = validatePhrases(b.phrases);
  if (b.autoMerge !== undefined) out.autoMerge = validateAutoMerge(b.autoMerge);
  if (b.brain !== undefined) out.brain = validateBrain(b.brain);
  if (b.todayReminder !== undefined) {
    try { out.todayReminder = validateTodayReminder(b.todayReminder); } catch (e: any) { throw new SettingsError(String(e?.message ?? e)); }
  }
  if (b.calendarAlert !== undefined) {
    try { out.calendarAlert = validateCalendarAlert(b.calendarAlert); } catch (e: any) { throw new SettingsError(String(e?.message ?? e)); }
  }
  if (b.importantDays !== undefined) {
    if (!IMPORTANT_DAYS.includes(b.importantDays as number)) throw new SettingsError(`importantDays must be one of ${IMPORTANT_DAYS.join(", ")}`);
    out.importantDays = b.importantDays as number;
  }
  if (b.character !== undefined) {
    if (!isCharacterId(b.character)) throw new SettingsError(`character must be one of ${characterOptions().map((c) => c.id).join(", ")}`);
    out.character = b.character;
  }
  if (b.user !== undefined) {
    const u = b.user as Record<string, unknown>;
    if (!u || typeof u !== "object" || Array.isArray(u) || Object.keys(u).some((k) => k !== "name" && k !== "aliases")) throw new SettingsError("user must be { name, aliases }");
    out.user = {};
    if (u.name !== undefined) {
      if (u.name !== null && typeof u.name !== "string") throw new SettingsError("user.name must be text");
      const name = typeof u.name === "string" ? u.name.replace(/\s+/g, " ").trim() : "";
      out.user.name = name || null;
    }
    if (u.aliases !== undefined) {
      if (!Array.isArray(u.aliases) || u.aliases.length > 20 || !u.aliases.every((x) => typeof x === "string" && x.trim().length <= 60)) throw new SettingsError("user.aliases: 다른 이름 목록, 20개까지, 이름마다 60자까지");
      out.user.aliases = [...new Set((u.aliases as string[]).map((x) => x.replace(/\s+/g, " ").trim()).filter(Boolean))];
    }
  }
  for (const k of ["onboarded", "readSessions", "notionWrite"] as const) {
    if (b[k] === undefined) continue;
    if (typeof b[k] !== "boolean") throw new SettingsError(`${k} must be true or false`);
    out[k] = b[k] as boolean;
  }
  if (b.repoRoots !== undefined) {
    if (!Array.isArray(b.repoRoots) || b.repoRoots.some((x) => typeof x !== "string" || !x.trim() || !isAbsolute(x.trim()))) throw new SettingsError("repoRoots must list absolute folder paths");
    out.repoRoots = [...new Set((b.repoRoots as string[]).map((x) => x.trim().replace(/\/+$/, "") || "/"))];
  }
  return out;
}

const okMcpName = (x: unknown) => typeof x === "string" && /^[A-Za-z0-9_.:-]{1,64}$/.test(x);
const okEmail = (x: unknown): x is string => typeof x === "string" && x.length <= 200 && /^[^\s@<>]+@[^\s@<>]+$/.test(x.trim());

// 커넥터: 기능마다 { mode: "mcp", server } (등록한 MCP 서버로 연결). calendar 는 { timeZone, email } 도 받는다(ICS 시간대·내 이메일, email null = 지움).
// 서버 이름이 알려진 프리셋의 서버면 그 프리셋의 도구 이름을 같이 쓴다
export function validateConnectors(raw: unknown): NonNullable<SettingsPatch["connectors"]> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !Object.keys(raw).length) throw new SettingsError("connectors must be an object");
  const out: Record<string, unknown> = {};
  for (const [cap, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!(CAPABILITIES as readonly string[]).includes(cap)) throw new SettingsError(`unknown connector: ${cap}`);
    const c = v as Record<string, unknown>;
    if (!c || typeof c !== "object" || Array.isArray(c) || !Object.keys(c).length) throw new SettingsError(`connectors.${cap} must be an object`);
    if (c.mode !== undefined) {
      if (c.mode !== "mcp" || !MODES[cap as Capability].includes("mcp") || !okMcpName(c.server) || Object.keys(c).some((k) => k !== "mode" && k !== "server")) throw new SettingsError(`connectors.${cap}: { mode: "mcp", server: <등록한 MCP 서버 이름> } 만 받아요`);
      const preset = Object.entries(PRESETS[cap as Capability] ?? {}).find(([, p]) => p.server === c.server)?.[0];
      out[cap] = { mode: "mcp", server: c.server, ...(preset ? { preset } : {}) };
      continue;
    }
    if (cap !== "calendar" || Object.keys(c).some((k) => k !== "timeZone" && k !== "email")) throw new SettingsError(`connectors.${cap}: 알 수 없는 값`);
    const cal: { timeZone?: string; email?: string | null } = {};
    if (c.timeZone !== undefined) {
      if (typeof c.timeZone !== "string" || c.timeZone.length > 64) throw new SettingsError("connectors.calendar.timeZone: 시간대 이름(예: Asia/Seoul)");
      try { new Intl.DateTimeFormat("en", { timeZone: c.timeZone }); } catch { throw new SettingsError(`connectors.calendar.timeZone: 모르는 시간대(${c.timeZone})`); }
      cal.timeZone = c.timeZone;
    }
    if (c.email !== undefined) {
      if (c.email !== null && !okEmail(c.email)) throw new SettingsError("connectors.calendar.email: 이메일 주소 모양이 아니에요");
      cal.email = c.email === null ? null : (c.email as string).trim();
    }
    out[cap] = cal;
  }
  return out;
}

// 등록된 MCP 서버 이름: ~/.claude.json 이 바뀐 때만 다시 읽는다(큰 파일이라 설정을 열 때마다 읽지 않게)
let mcpNamesCache: { key: string; names: string[] } | undefined;
function mcpServerNames(): string[] {
  const p = join(homedir(), ".claude.json");
  let key: string;
  try { const st = statSync(p); key = `${st.mtimeMs}:${st.size}`; } catch { return []; }
  if (mcpNamesCache?.key !== key) mcpNamesCache = { key, names: registeredMcpServerNames(p) };
  return mcpNamesCache.names;
}

// 뇌: 아는 provider 만, 키는 공백 없는 글(null = 지우기), 모델은 이름 모양만 본다(Gemini·GPT 이름도 받는다)
export function validateBrain(raw: unknown): BrainPatch {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new SettingsError("brain must be an object");
  const r = raw as Record<string, unknown>;
  for (const k of Object.keys(r)) if (k !== "provider" && k !== "keys" && k !== "model" && k !== "fallback") throw new SettingsError(`unknown key: brain.${k}`);
  const out: BrainPatch = {};
  if (r.provider !== undefined) {
    if (typeof r.provider !== "string" || !(BRAIN_PROVIDERS as readonly string[]).includes(r.provider)) throw new SettingsError(`brain.provider must be one of ${BRAIN_PROVIDERS.join(", ")}`);
    out.provider = r.provider as BrainProvider;
  }
  if (r.keys !== undefined) {
    if (!r.keys || typeof r.keys !== "object" || Array.isArray(r.keys)) throw new SettingsError("brain.keys must be an object");
    const keys: Partial<Record<BrainKey, string | null>> = {};
    for (const [k, v] of Object.entries(r.keys as Record<string, unknown>)) {
      if (!(k in BRAIN_KEY_FIELD)) throw new SettingsError(`unknown key: brain.keys.${k}`);
      if (v === null) { keys[k as BrainKey] = null; continue; }
      // 오류 글에 키를 넣지 않는다
      if (typeof v !== "string" || !v.trim() || /\s/.test(v.trim())) throw new SettingsError(`brain.keys.${k} must be a key without spaces`);
      keys[k as BrainKey] = v.trim();
    }
    out.keys = keys;
  }
  if (r.fallback !== undefined) {
    if (!Array.isArray(r.fallback) || r.fallback.length > BRAIN_PROVIDERS.length) throw new SettingsError("brain.fallback must be a list");
    const seen = new Set<string>();
    out.fallback = r.fallback.map((e: any) => {
      if (typeof e?.provider !== "string" || e.provider === "local" || !(BRAIN_PROVIDERS as readonly string[]).includes(e.provider) || seen.has(e.provider)) throw new SettingsError("brain.fallback needs distinct known providers (not local)");
      seen.add(e.provider);
      if (e.model !== undefined && e.model !== null && (typeof e.model !== "string" || !MODEL_ID.test(e.model))) throw new SettingsError("brain.fallback model must be a model id");
      return { provider: e.provider as BrainProvider, ...(e.model ? { model: e.model as string } : {}) };
    });
  }
  if (r.model !== undefined) {
    if (r.model !== null && (typeof r.model !== "string" || !MODEL_ID.test(r.model))) throw new SettingsError("brain.model must be a model id");
    out.model = r.model === "default" ? null : (r.model as string | null);
  }
  return out;
}

// 문구: 아는 키만, 값은 글(여러 줄)·줄 배열·null. 빈 글·null = 기본값으로. 그 문구가 모르는 {자리표시}는 거절(줄 수·길이 제한은 없다)
export function validatePhrases(raw: unknown): Record<string, string[] | null> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new SettingsError("phrases must be an object");
  const out: Record<string, string[] | null> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const def = phraseDef(k);
    if (!def) throw new SettingsError(`unknown phrase: ${k}`);
    if (v === null) { out[k] = null; continue; }
    if (typeof v !== "string" && !(Array.isArray(v) && v.every((x) => typeof x === "string"))) throw new SettingsError(`phrases.${k} must be text`);
    const lines = phraseLines(v);
    for (const l of lines) {
      const bad = unknownVars(l, def.vars);
      if (bad.length) throw new SettingsError(`phrases.${k}: 모르는 자리표시 ${bad.map((x) => `{${x}}`).join(" ")} — ${def.vars.length ? `쓸 수 있는 것: ${def.vars.map((x) => `{${x}}`).join(" ")}` : "이 문구는 자리표시를 못 써요"}`);
    }
    // 기본값과 같으면 고친 게 아니다(기본이 바뀌면 따라가게)
    out[k] = lines.length && lines.join("\n") !== defaultLines(k).join("\n") ? lines : null;
  }
  return out;
}

// 자동 머지 레포: owner/name(github 링크도 받아 owner/name 으로) 목록, 중복은 하나로
export function validateAutoMerge(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new SettingsError("autoMerge must be a list of owner/name");
  if (raw.length > AUTO_MERGE_MAX) throw new SettingsError(`autoMerge: ${AUTO_MERGE_MAX}개까지예요`);
  const out: string[] = [];
  for (const x of raw) {
    const s = normSlug(x);
    if (!s) throw new SettingsError(`autoMerge: owner/name 모양이 아니에요(${String(x).slice(0, 80)})`);
    if (!inAutoMerge(out, s)) out.push(s);
  }
  return out;
}

// 고친 문구 합치기: null 이면 빼고, 줄이 있으면 넣는다
function mergePhrases(cur: Record<string, unknown>, patch: Record<string, string[] | null>): Record<string, unknown> {
  const next = { ...cur };
  for (const [k, v] of Object.entries(patch)) {
    if (v) next[k] = v;
    else delete next[k];
  }
  return next;
}

// config.json 에 합쳐 쓰기: 다른 키는 그대로, models·briefing 은 키 단위로 합친다. 원자적(임시 파일 → rename)
export function mergeConfigFile(path: string, patch: SettingsPatch): Record<string, unknown> {
  let cur: Record<string, unknown> = {};
  if (existsSync(path)) {
    const raw = readFileSync(path, "utf8");
    if (raw.trim()) {
      let v: unknown;
      try { v = JSON.parse(raw); } catch (e) { throw new ConfigFileError(`${configErrorText(e).replace(/ 안전 모드로 켰어요\./, " 설정을 저장하지 못했어요(파일은 덮어쓰지 않았어요).")}`); }
      if (!v || typeof v !== "object" || Array.isArray(v)) throw new ConfigFileError("설정 파일(config.json)이 { … } 모양이 아니라서 설정을 저장하지 못했어요(파일은 덮어쓰지 않았어요). 파일을 고친 뒤 데몬을 다시 켜 주세요");
      cur = v as Record<string, unknown>;
    }
  }
  const obj = (x: unknown) => (x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : {});
  const next = { ...cur };
  if (patch.models && Object.keys(patch.models).length) next.models = { ...obj(cur.models), ...patch.models };
  if (patch.briefing?.exclude) next.briefing = { ...obj(cur.briefing), exclude: patch.briefing.exclude };
  if (patch.phrases && Object.keys(patch.phrases).length) {
    const p = mergePhrases(obj(cur.phrases), patch.phrases);
    if (Object.keys(p).length) next.phrases = p;
    else delete next.phrases;
  }
  if (patch.autoMerge) next.autoMerge = patch.autoMerge; // 빈 목록도 그대로 쓴다(씨앗으로 돌아가지 않게)
  if (patch.directiveFrom) next.directiveFrom = patch.directiveFrom;
  if (patch.slackMuted) next.slackMuted = patch.slackMuted;
  if (patch.allowMcp) next.allowMcp = patch.allowMcp;
  if (patch.gitAuthor) next.gitAuthor = { ...obj(cur.gitAuthor), ...patch.gitAuthor };
  if (patch.tineGraph !== undefined) { if (patch.tineGraph) next.tineGraph = patch.tineGraph; else delete next.tineGraph; }
  if (patch.connectors) {
    const conns = { ...obj(cur.connectors) };
    for (const [cap, v] of Object.entries(patch.connectors)) {
      if ("mode" in v) { conns[cap] = v; continue; } // 서버를 새로 고르면 그 칸을 통째로 바꾼다(이전 토큰·주소·도구 이름은 이 모드에서 안 쓴다)
      const old = conns[cap];
      const c: Record<string, unknown> = { ...(typeof old === "string" ? { mode: old } : obj(old)), ...v };
      if (c.email === null) delete c.email;
      conns[cap] = c;
    }
    next.connectors = conns;
  }
  if (patch.sshHosts) next.sshHosts = patch.sshHosts;
  if (patch.sessionHosts) next.sessionHosts = patch.sessionHosts;
  if (patch.jobDirs) next.jobDirs = patch.jobDirs;
  if (patch.brain) {
    const br = { ...obj(cur.brain) };
    if (patch.brain.provider) br.provider = patch.brain.provider;
    for (const [k, v] of Object.entries(patch.brain.keys ?? {})) {
      const f = BRAIN_KEY_FIELD[k as BrainKey];
      if (v) br[f] = v;
      else delete br[f];
    }
    if (patch.brain.fallback) br.fallback = patch.brain.fallback;
    if (Array.isArray(br.fallback)) { // 첫 뇌가 된 것은 순서에서 뺀다
      const rest = (br.fallback as BrainFallback[]).filter((e) => e.provider !== br.provider);
      if (rest.length) br.fallback = rest; else delete br.fallback;
    }
    next.brain = br;
    if (patch.brain.model !== undefined) {
      const m = { ...obj(next.models) };
      if (patch.brain.model) m.general = patch.brain.model;
      else delete m.general;
      if (Object.keys(m).length) next.models = m;
      else delete next.models;
    }
  }
  if (patch.user) {
    const u = { ...obj(cur.user) };
    if (patch.user.name !== undefined) { if (patch.user.name) u.name = patch.user.name; else delete u.name; }
    if (patch.user.aliases) u.aliases = patch.user.aliases;
    next.user = u;
  }
  if (patch.repoRoots) next.repoRoots = patch.repoRoots;
  if (patch.todayReminder) next.todayReminder = patch.todayReminder;
  if (patch.onboarded !== undefined) next.onboarded = patch.onboarded;
  if (patch.readSessions !== undefined) next.readSessions = patch.readSessions;
  if (patch.notionWrite !== undefined) next.notionWrite = patch.notionWrite;
  if (patch.calendarAlert) next.calendarAlert = patch.calendarAlert; // [] 도 그대로 쓴다(끔)
  if (patch.importantDays) next.importantDays = patch.importantDays;
  if (patch.character) next.character = patch.character;
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
  return next;
}

// 브리핑 과제 글: 뺀 출처는 확인하지도, 말하지도 않게 그 번호 줄을 빼고(번호는 다시 매김) 한 줄로 못 박는다. 뺀 게 없으면 원래 글 그대로.
// 과제 글은 커넥터 상태에 따라 briefing-sources.ts briefingTask 가 만든다 — 여기서는 그 줄들을 걸러만 낸다(문구는 그대로)
export function excludeBriefingSources(base: string, exclude: readonly string[] = []): string {
  const ex = BRIEFING_SOURCES.filter((s) => exclude.includes(s.id));
  if (!ex.length) return base;
  const skip = new Set<string>(ex.map((s) => s.id));
  const all = base.split("\n");
  const out: string[] = [];
  let n = 0;
  for (const [i, l] of all.entries()) {
    const m = i > 0 ? /^\d+\) (.*)$/.exec(l) : null;
    if (!m) { out.push(l); continue; }
    const body = m[1];
    if ([...skip].some((id) => body.startsWith(STEP_HEAD[id as keyof typeof STEP_HEAD]))) continue;
    out.push(`${++n}) ${body}`);
  }
  // 번호 줄 바로 뒤에 못 박는 줄
  const last = out.reduce((k, l, i) => (/^\d+\) /.test(l) ? i : k), 0);
  out.splice(last + 1, 0, `사용자가 브리핑에서 뺀 출처: ${ex.map((s) => s.label).join(", ")} — 이 출처는 도구로 확인하지도, 답에 언급하지도 마.`);
  return out.join("\n");
}

export class Settings {
  private cfg: Config;
  private path: string;
  private env: NodeJS.ProcessEnv;
  private onChange?: (keys: string[]) => void;
  // 저장했지만 데몬이 다시 켜져야 적용되는 연결. cfg.connectors 는 그대로 둬야 main 의 reloadConnectors 가 바뀜을 알아본다 — 화면에만 저장한 값을 보인다
  private savedConnectors?: Connectors;
  constructor(cfg: Config, opts: { path?: string; env?: NodeJS.ProcessEnv; onChange?: (keys: string[]) => void } = {}) {
    this.cfg = cfg;
    this.onChange = opts.onChange;
    this.path = opts.path ?? join(HOME_DIR, "config.json");
    this.env = opts.env ?? process.env;
    setPhrases(cfg.phrases); // config.json 의 고친 문구를 바로 쓴다
    setCharacter(cfg.character); // 캐릭터 말투·문구 기본값
  }

  view(): SettingsView {
    const c = this.cfg, conns = this.savedConnectors ?? c.connectors;
    return {
      models: { quick: c.models.quick ?? DEFAULT_QUICK, general: c.models.general, code: c.models.code, light: c.models.light },
      modelRoles: MODEL_ROLES.map((role) => ({ role, label: MODEL_ROLE_LABEL[role] })),
      modelOptions: modelOptions(c),
      envLocked: MODEL_ROLES.filter((r) => !!this.env[MODEL_ENV[r]]),
      briefing: { exclude: (c.briefing?.exclude ?? []).filter((x): x is BriefingSource => SOURCE_IDS.has(x)), sources: BRIEFING_SOURCES.map((s) => ({ ...s })) },
      phrases: PHRASES.map((p) => ({ key: p.key, group: p.group, label: p.label, vars: [...p.vars], default: [...defaultLines(p.key)], value: c.phrases?.[p.key]?.length ? [...c.phrases[p.key]] : null })),
      autoMerge: [...(c.autoMerge ?? [])],
      todayReminder: todayReminderOf(c.todayReminder),
      calendarAlert: calendarAlertOf(c.calendarAlert),
      importantDays: importantDaysOf(c.importantDays),
      brain: {
        provider: c.brain?.provider ?? "claude-code", model: c.models.general, fallback: (c.brain?.fallback ?? []).map((e) => ({ ...e })),
        // genspark: 설정에 키가 있거나, Genspark 를 고른 채 gsk login 파일에 키가 있으면 true(키 값은 내보내지 않는다).
        // 고르지 않았으면 gsk login 만 해 둔 것으로 「연결됨」이 되지 않게 파일은 보지 않는다
        keys: { gemini: !!c.brain?.geminiApiKey, openai: !!c.brain?.openaiApiKey, anthropic: !!c.brain?.anthropicApiKey, genspark: !!c.brain?.gensparkApiKey || (c.brain?.provider === "genspark" && !!gskLoginKey(this.env)) },
      },
      character: isCharacterId(c.character) ? c.character : DEFAULT_CHARACTER,
      characters: characterOptions(),
      user: { ...(c.user?.name ? { name: c.user.name } : {}), aliases: [...(c.user?.aliases ?? [])] },
      gitAuthor: { ...c.gitAuthor },
      tineGraph: c.tineGraph ?? null,
      allowMcp: [...(c.allowMcp ?? [])],
      mcpServers: mcpServerNames(),
      connectors: Object.fromEntries(CAPABILITIES.map((cap) => { const x = conns[cap]; return [cap, { mode: x.mode, ...(x.mode === "mcp" ? { server: x.server } : {}) }]; })) as SettingsView["connectors"],
      calendar: conns.calendar.mode === "api" ? { timeZone: conns.calendar.timeZone, email: conns.calendar.email ?? "" } : null,
      repoRoots: [...(c.repoRoots ?? [])],
      onboarded: c.onboarded !== false,
      readSessions: c.readSessions !== false,
      notionWrite: c.notion ? c.notionWrite !== false : null,
      slackMuted: [...(c.slackMuted ?? [])],
      sshHosts: [...c.sshHosts], sessionHosts: [...c.sessionHosts], jobDirs: { ...c.jobDirs },
      configPath: this.path,
    };
  }

  // 검증 → 파일에 쓰고 → 메모리 cfg 를 바로 바꾼다(파일 쓰기가 실패하면 메모리도 그대로)
  put(body: unknown): PutResult {
    let patch: SettingsPatch;
    try { patch = validatePatch(body, this.cfg); } catch (e: any) { return { ok: false, status: 400, error: String(e?.message ?? e) }; }
    if (patch.onboarded !== undefined) patch = this.withCurrentDefaults(patch);
    let file: Record<string, unknown>;
    try { file = mergeConfigFile(this.path, patch); } catch (e: any) {
      if (e instanceof ConfigFileError) return { ok: false, status: 409, error: e.message };
      return { ok: false, status: 500, error: `설정 파일을 쓰지 못했어요(${e?.code ?? "오류"}). 폴더 권한·남은 공간을 확인해 주세요` };
    }
    if (patch.connectors) this.savedConnectors = resolveConnectors(this.env, file);
    if (patch.models) Object.assign(this.cfg.models, patch.models);
    if (patch.briefing?.exclude) this.cfg.briefing = { ...(this.cfg.briefing ?? {}), exclude: patch.briefing.exclude };
    if (patch.phrases) {
      this.cfg.phrases = mergePhrases(this.cfg.phrases ?? {}, patch.phrases) as Record<string, string[]>;
      setPhrases(this.cfg.phrases); // 다음 말풍선부터 바로
    }
    if (patch.autoMerge) this.cfg.autoMerge = [...patch.autoMerge];
    if (patch.directiveFrom) this.cfg.directiveFrom = [...patch.directiveFrom];
    if (patch.slackMuted) this.cfg.slackMuted = [...patch.slackMuted]; // main 의 onChange 가 DB 로 옮긴다 — 다음 읽기부터
    if (patch.sshHosts) this.cfg.sshHosts = [...patch.sshHosts];
    if (patch.sessionHosts) this.cfg.sessionHosts = [...patch.sessionHosts];
    if (patch.jobDirs) this.cfg.jobDirs = { ...patch.jobDirs };
    if (patch.sshHosts) { // jobHosts = config.json 의 jobHosts + sshHosts (config.ts 와 같은 합침). main 의 폴이 cfg 를 매번 읽는다
      const own = Array.isArray(file.jobHosts) ? file.jobHosts : typeof file.jobHosts === "string" ? [file.jobHosts] : [];
      this.cfg.jobHosts = [...new Set([...own.filter(okJobHost), ...patch.sshHosts])];
    }
    if (patch.brain) {
      const b = { ...this.cfg.brain };
      if (patch.brain.provider) b.provider = patch.brain.provider;
      for (const [k, v] of Object.entries(patch.brain.keys ?? {})) {
        const f = BRAIN_KEY_FIELD[k as BrainKey];
        if (v) b[f] = v;
        else delete b[f];
      }
      if (patch.brain.fallback) b.fallback = patch.brain.fallback;
      if (b.fallback) { b.fallback = b.fallback.filter((e) => e.provider !== b.provider); if (!b.fallback.length) delete b.fallback; }
      resetBrainCooldowns(); // 키·순서를 바꾸면 쉬는 기록은 버린다
      agyWarm.reset(); // 모델·MCP 가 바뀔 수 있으니 미리 띄운 agy 도 버린다
      this.cfg.brain = b; // brain.ts·connections 가 매번 cfg.brain 을 읽으니 다음 질문부터 바로
      if (patch.brain.model !== undefined) this.cfg.models.general = patch.brain.model || DEFAULT_GENERAL_MODEL;
    }
    if (patch.user) {
      const u = { ...this.cfg.user };
      if (patch.user.name !== undefined) { if (patch.user.name) u.name = patch.user.name; else delete u.name; }
      if (patch.user.aliases) u.aliases = [...patch.user.aliases];
      this.cfg.user = u;
    }
    if (patch.allowMcp) this.cfg.allowMcp = [...patch.allowMcp]; // brain.ts 가 질문마다 cfg 를 읽으니 다음 질문부터
    if (patch.gitAuthor) this.cfg.gitAuthor = { ...this.cfg.gitAuthor, ...patch.gitAuthor };
    if (patch.tineGraph !== undefined) this.cfg.tineGraph = patch.tineGraph ? tineGraphOf(patch.tineGraph, []) : undefined;
    if (patch.repoRoots) this.cfg.repoRoots = [...patch.repoRoots];
    if (patch.onboarded !== undefined) this.cfg.onboarded = patch.onboarded; // main 이 onChange 로 첫 정리를 건다
    if (patch.readSessions !== undefined) this.cfg.readSessions = patch.readSessions;
    if (patch.notionWrite !== undefined) this.cfg.notionWrite = patch.notionWrite; // 다음 writeNotes(한 시간마다)부터
    if (patch.todayReminder) this.cfg.todayReminder = { ...patch.todayReminder, times: [...patch.todayReminder.times] }; // main 이 1분마다 cfg 를 읽으니 바로
    if (patch.calendarAlert) this.cfg.calendarAlert = { minutesBefore: [...patch.calendarAlert.minutesBefore] }; // CalendarSync 가 확인할 때마다 cfg 를 읽으니 바로
    if (patch.importantDays) this.cfg.importantDays = patch.importantDays; // main 의 onChange 가 바로 다시 읽는다
    if (patch.character) { this.cfg.character = patch.character; setCharacter(patch.character); } // 다음 말풍선·답부터(앱은 SSE state 로 그림을 바꾼다)
    this.onChange?.(Object.keys(patch));
    const locked = Object.keys(patch.models ?? {}).filter((r) => !!this.env[MODEL_ENV[r as ModelRole]]);
    return {
      ok: true, settings: this.view(), applied: "live", restartNeeded: false,
      ...(patch.connectors ? { note: "연결을 바꿨어요. 데몬이 다시 켜지면 적용돼요" } : {}),
      ...(locked.length ? { note: `${locked.map((r) => MODEL_ENV[r as ModelRole]).join(", ")} 환경변수가 있어서 데몬을 다시 켜면 그 값으로 돌아가요` } : {}),
    };
  }

  // onboarded 를 처음 적으면 config.json 이 "새 방식"(onboarding.ts)이 되어 빈 칸의 기본값이 바뀐다(작업 기록 끔·레포 폴더 없음·뇌 미선택).
  // 예전부터 쓰던 사람이 마법사를 다시 마쳐도 그대로 돌게, 지금 쓰는 값을 같이 적는다(정한 값은 그대로)
  private withCurrentDefaults(patch: SettingsPatch): SettingsPatch {
    let file: Record<string, unknown> = {};
    try { file = JSON.parse(readFileSync(this.path, "utf8")) ?? {}; } catch { file = {}; }
    const out: SettingsPatch = { ...patch };
    if (out.readSessions === undefined && typeof file.readSessions !== "boolean") out.readSessions = this.cfg.readSessions !== false;
    if (out.repoRoots === undefined && !Array.isArray(file.repoRoots)) out.repoRoots = [...(this.cfg.repoRoots ?? [])];
    const fileProvider = (file.brain as { provider?: unknown } | undefined)?.provider;
    if (!out.brain?.provider && !(typeof fileProvider === "string" && fileProvider.trim()) && !this.env.CY_AGENT_BRAIN?.trim())
      out.brain = { ...(out.brain ?? {}), provider: this.cfg.brain?.provider ?? "claude-code" };
    return out;
  }

  // 채팅 말로 자동 머지 레포 넣기·빼기(core.ts autoMergeFromModel) — 설정과 같은 파일·같은 cfg
  autoMergeOp(op: "add" | "remove", slug: string): { ok: true; changed: boolean; list: string[] } | { ok: false; error: string } {
    const cur = this.cfg.autoMerge ?? [];
    const has = inAutoMerge(cur, slug);
    if (op === "add" ? has : !has) return { ok: true, changed: false, list: [...cur] };
    const next = op === "add" ? [...cur, slug] : cur.filter((x) => x.toLowerCase() !== slug.toLowerCase());
    const r = this.put({ autoMerge: next });
    return r.ok ? { ok: true, changed: true, list: r.settings.autoMerge } : { ok: false, error: r.error };
  }
}
