import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "./store.ts";
import { addDays, draftViews, dueAt, editDraft, fetchTopics, md, noteBody, notionTick, propsFor, skipDraft, topicFor, weekStart, writeDraft, type Topic } from "./notion-log.ts";
import type { DayNote } from "./research-note.ts";
import type { ExecFileLike } from "./providers.ts";

const T: Topic[] = [
  { name: "Poly2MsgLeaks", page: "39cd2f02-2ff6-801f-af92-ea273c41f8f4", log: "ds-p2m" },
  { name: "ReplayTheSeeds (구 NARC)", page: "39cd2f02-2ff6-80e0-9aa1-ffec8c17a340", log: "ds-narc" },
  { name: "UL-HPF-DPO", page: "3a2d2f02-2ff6-8114-a781-f4fa7c464c7d", log: "ds-ul" },
  { name: "DP-PoSS-DPO", page: "3a2d2f02-2ff6-81bd-8cc2-d0df0939072a", log: "ds-poss" },
];

test("topicFor: 폴더·붙인 이름이 주제 이름에 든 주제가 하나뿐일 때만, topics 설정이 먼저", () => {
  assert.equal(topicFor("pacl-reo:/home/reo/Documents/Repository/poly2msgleaks", undefined, T)?.log, "ds-p2m");
  assert.equal(topicFor("pacl-205:/home/user/reo/narc", "narc", T)?.log, "ds-narc");
  assert.equal(topicFor("pacl-208:/home/user/reo/dp", undefined, T), undefined, "dp 는 두 글자 — 짝짓지 않는다");
  assert.equal(topicFor("/x/dpo", undefined, T), undefined, "두 주제에 걸리면 안 쓴다");
  assert.equal(topicFor("pacl-208:/home/user/reo/dp", undefined, T, { "pacl-208:/home/user/reo/dp": "UL-HPF-DPO" })?.log, "ds-ul");
  assert.equal(topicFor("pacl-208:/home/user/reo/dp", undefined, T, { "pacl-208:/home/user/reo/dp": "3a2d2f022ff681bd8cc2d0df0939072a" })?.log, "ds-poss", "페이지 id 로도");
  assert.equal(topicFor("/r/poly2msgleaks", undefined, T, { "/r/poly2msgleaks": "" }), undefined, "\"\" 면 안 쓴다");
});

test("md: 한 줄로, 노션 특수 문자는 막고 코드 표시는 살린다", () => {
  assert.equal(md("a\n b ~ $5 <x> [l] `c`"), "a b \\~ \\$5 \\<x\\> \\[l\\] `c`");
  assert.equal(md("x".repeat(10), 5), "xxxx…");
});

test("dueAt: 그날 21시, 6시간 안 남았으면 다음 날 21시", () => {
  assert.equal(new Date(dueAt(new Date("2026-11-30T09:00:00+09:00").getTime())).toISOString(), new Date("2026-11-30T21:00:00+09:00").toISOString());
  assert.equal(new Date(dueAt(new Date("2026-11-30T16:00:00+09:00").getTime())).toISOString(), new Date("2026-12-01T21:00:00+09:00").toISOString());
  assert.equal(weekStart("2026-11-30"), "2026-11-30"); // 월요일
  assert.equal(weekStart("2026-12-06"), "2026-11-30"); // 일요일
  assert.equal(addDays("2026-11-30", -7), "2026-11-23");
});

test("propsFor: 속성은 모양으로 찾고, 없는 유형 값은 넣지 않는다", () => {
  const schema = { 제목: { type: "title" }, 날짜: { type: "date" }, "한 줄 요약": { type: "rich_text" }, 유형: { type: "select", select: { options: [{ name: "결과" }] } }, 리마인드: { type: "status" } };
  const d = { kind: "note", day: "2026-11-29", target: "ds", title: "t", type: "결과", summary: "s", body: "", status: "draft", due: "" } as const;
  assert.deepEqual(propsFor(schema, d), { 제목: { title: [{ text: { content: "t" } }] }, 날짜: { date: { start: "2026-11-29" } }, "한 줄 요약": { rich_text: [{ text: { content: "s" } }] }, 유형: { select: { name: "결과" } } });
  assert.equal("유형" in propsFor(schema, { ...d, type: "결정" }), false);
  assert.deepEqual(propsFor({ 기간: { type: "date" } }, { ...d, kind: "week", day: "2026-11-23" }), { 기간: { date: { start: "2026-11-23", end: "2026-11-29" } } });
});

// 노션 REST 가짜: 부른 요청을 남기고 경로별로 답한다
function fakeNotion(routes: Record<string, unknown>) {
  const calls: { method: string; path: string; body?: any; auth?: string; version?: string }[] = [];
  const f = (async (url: string, init: any) => {
    const path = String(url).replace("https://api.notion.com/v1", "");
    calls.push({ method: init.method, path, body: init.body ? JSON.parse(init.body) : undefined, auth: init.headers.Authorization, version: init.headers["Notion-Version"] });
    const key = Object.keys(routes).find((k) => `${init.method} ${path}`.startsWith(k));
    if (!key) return new Response(JSON.stringify({ code: "object_not_found", message: "없음" }), { status: 404 });
    return new Response(JSON.stringify(routes[key]), { status: 200 });
  }) as unknown as typeof fetch;
  return { f, calls };
}

test("fetchTopics: 주제 행 아래 「기록」 DB 의 data source 만, 없는 행은 뺀다", async () => {
  const { f, calls } = fakeNotion({
    "POST /data_sources/rec/query": { results: [{ id: "row1", properties: { Name: { type: "title", title: [{ plain_text: "Poly2MsgLeaks" }] } } }, { id: "row2", properties: { Name: { type: "title", title: [{ plain_text: "활동" }] } } }], has_more: false },
    "GET /blocks/row1/children": { results: [{ type: "paragraph" }, { type: "child_database", id: "db0", child_database: { title: "표" } }, { type: "child_database", id: "db1", child_database: { title: "Poly2MsgLeaks 연구 기록" } }] },
    "GET /blocks/row2/children": { results: [] },
    "GET /databases/db1": { data_sources: [{ id: "ds1" }] },
  });
  assert.deepEqual(await fetchTopics({ token: "ntn_x", records: "rec", topics: {} }, f), [{ name: "Poly2MsgLeaks", page: "row1", log: "ds1" }]);
  assert.equal(calls[0].auth, "Bearer ntn_x");
  assert.equal(calls[0].version, "2026-03-11");
});

const at = (s: string) => new Date(`${s}+09:00`).getTime();
const empty: DayNote = { day: "2026-11-29", focus: { seconds: 0, longest: 0 }, sessions: [], jobs: [], meetings: [], done: [], skipped: [], added: [], commits: [] };

test("notionTick: 어제 기록으로 주제별 초안 → 고치기 → 쓸 시각에 노션에 씀. 비밀값은 뇌에 안 넘긴다", async () => {
  const store = new Store(":memory:");
  const key = "pacl-reo:/home/reo/Documents/Repository/poly2msgleaks";
  const n: DayNote = {
    ...empty,
    sessions: [
      { project: key, items: [{ title: "CHES 리버털 수치 확인", tool: "Codex", turns: 5, files: 2, ask: "52/100 이 맞는지 봐줘", result: "52/100 성공, 48건은 LIMIT 종료 ghp_abcdefghijklmnopqrstuvwxyz0123" }] },
      { project: "/Users/me/other", items: [{ title: "다른 일", tool: "Claude Code", turns: 2, files: 0 }] },
    ],
    jobs: [{ id: "job:pacl-reo:1", name: "q7 sweep", seconds: 3600, code: 0, host: "pacl-reo", cwd: "/home/reo/Documents/Repository/poly2msgleaks/exp", cmd: "python q7.py" }],
    commits: [{ repo: "poly2msgleaks", path: key, sha: "465e34fbe0", subject: "rebuttal 수치 반영" }],
  };
  store.upsertNode("note-report:2026-11-29", "note-report", "2026-11-29", { summary: [], experiments: {}, projects: { [key]: ["리버털 수치 검토 완료"] }, next: [], final: true });
  store.upsertNode("notion-topics", "notion-topics", "노션 주제", { list: T }, new Date(at("2026-11-30T09:00:00")).toISOString());
  let prompt = "", calls = 0, args: readonly string[] = [];
  const answer = { notes: [{ i: 0, title: "Q7 성공 52건과 Q10 실패 48건 분리", type: "결과", summary: "52/100 복구 확인, Q10 구조 실패", conclusion: "Q7 단계에서만 복구 성공", tried: ["키 100개 Q7→Q10"], found: ["52/100 복구 · 48건 LIMIT 종료"], meaning: [], next: ["Q10 실패 원인 확인 필요"] }, { i: 9, title: "없는 주제", type: "결과", summary: "", conclusion: "", tried: [], found: [], meaning: [], next: [] }] };
  const execFile: ExecFileLike = async (_f, a, o) => { calls++; args = a; prompt = String(o?.input); return { stdout: `{"type":"item.completed","item":{"type":"agent_message","text":${JSON.stringify(JSON.stringify(answer))}}}\n`, stderr: "" }; };
  const cfg = { brain: { provider: "codex" }, models: { general: "gpt-6.1-terra" }, onboarded: true, notion: { token: "ntn_x", records: "rec", topics: {} } } as any;
  const { f, calls: http } = fakeNotion({
    "GET /data_sources/ds-p2m": { properties: { 제목: { type: "title" }, 날짜: { type: "date" }, "한 줄 요약": { type: "rich_text" }, 유형: { type: "select", select: { options: [{ name: "결과" }] } } } },
    "POST /pages": { url: "https://www.notion.so/page1" },
  });
  const made: string[][] = [];
  let now = at("2026-11-30T09:00:00");
  const deps = { fetch: f, onDrafts: (ids: string[]) => made.push(ids), brain: { codex: { execFile, commandExists: () => true }, exists: () => true }, now: () => now };
  await notionTick(cfg, store, n, deps);
  assert.equal(calls, 1);
  assert.deepEqual(args.slice(args.indexOf("-m"), args.indexOf("-m") + 2), ["-m", "gpt-6.1-terra"], "Codex 뇌는 고른 모델로");
  assert.match(prompt, /q7 sweep/);
  assert.ok(!prompt.includes("ghp_abc"), "세션 글의 비밀값은 가린다");
  assert.ok(!prompt.includes("다른 일"), "노션 주제가 없는 레포는 안 넘긴다");
  const id = "notion-draft:note:2026-11-29:39cd2f022ff6801faf92ea273c41f8f4";
  assert.deepEqual(made, [[id]]);
  const [d] = draftViews(store, now);
  assert.equal(d.status, "draft");
  assert.equal(d.target, "ds-p2m");
  assert.match(d.body, /^## 한 줄 결론\nQ7 단계에서만 복구 성공\n/);
  assert.match(d.body, /## 확인한 것\n- 52\/100 복구 · 48건 LIMIT 종료/);
  assert.match(d.body, /- 커밋 `465e34f` rebuttal 수치 반영/);
  assert.match(d.body, /- 실험 q7 sweep · pacl-reo:\/home\/reo\/Documents\/Repository\/poly2msgleaks\/exp · 완료 · 1시간/);
  assert.ok(!d.body.includes("## 해석"), "빈 구역은 안 쓴다");
  assert.equal(http.filter((c) => c.method === "POST").length, 0, "쓸 시각 전엔 안 쓴다");

  await notionTick(cfg, store, n, deps);
  assert.equal(calls, 1, "같은 날은 한 번만 만든다");

  assert.deepEqual(editDraft(store, id, { title: "", body: "x" }, now), { error: "제목을 비울 수 없어요" });
  assert.deepEqual(editDraft(store, id, { type: "아무거나" }, now), { error: "유형을 확인해 주세요" });
  assert.deepEqual(editDraft(store, id, { summary: "고친 요약" }, now), { ok: true });

  now = at("2026-11-30T21:30:00");
  await notionTick(cfg, store, n, deps);
  const post = http.find((c) => c.method === "POST" && c.path === "/pages")!;
  assert.deepEqual(post.body.parent, { type: "data_source_id", data_source_id: "ds-p2m" });
  assert.deepEqual(post.body.properties["한 줄 요약"], { rich_text: [{ text: { content: "고친 요약" } }] });
  assert.equal(post.body.markdown, d.body);
  const [w] = draftViews(store, now);
  assert.equal(w.status, "written");
  assert.equal(w.url, "https://www.notion.so/page1");
  assert.deepEqual(editDraft(store, id, { summary: "또" }, now), { error: "이미 쓰거나 안 쓰기로 한 초안이에요" });
  assert.equal(skipDraft(store, id, now), false);
  await assert.rejects(writeDraft(cfg.notion, store, id, f), /쓸 초안이 없어요/);
});

test("notionTick: 끝나지 않은 보고서면 기다리고, 실패한 쓰기는 오류를 남기고 다음에 다시", async () => {
  const store = new Store(":memory:");
  store.upsertNode("notion-topics", "notion-topics", "노션 주제", { list: T }, new Date().toISOString());
  store.upsertNode("note-report:2026-11-29", "note-report", "2026-11-29", { summary: [], projects: {}, next: [] }); // final 아님
  let calls = 0;
  const execFile: ExecFileLike = async () => { calls++; return { stdout: "", stderr: "" }; };
  const cfg = { brain: { provider: "codex" }, models: { general: "x" }, onboarded: true, notion: { token: "t", records: "rec", topics: {} } } as any;
  await notionTick(cfg, store, empty, { brain: { codex: { execFile, commandExists: () => true }, exists: () => true }, fetch: fakeNotion({}).f });
  assert.equal(calls, 0);
  assert.equal(store.markOf("notion-note:2026-11-29"), undefined);

  store.upsertNode("notion-draft:note:2026-11-28:p", "notion-draft", "t", { kind: "note", day: "2026-11-28", target: "ds-x", title: "t", summary: "", body: "b", status: "draft", due: new Date(0).toISOString() });
  await notionTick(cfg, store, empty, { fetch: fakeNotion({}).f, brain: { exists: () => false } });
  const [d] = draftViews(store);
  assert.equal(d.status, "draft");
  assert.match(d.error ?? "", /노션 404 object_not_found/);
  assert.equal(skipDraft(store, d.id), true);
  assert.equal(draftViews(store)[0].status, "skipped");
});

test("noteBody: 다음에 확인할 것·출처 줄", () => {
  const b = noteBody({ title: "t", type: "결과", summary: "", conclusion: "", tried: [], found: [], meaning: [], next: ["a"] }, { topic: T[0], keys: [], commits: [], sessions: [{ title: "s" }], jobs: [], report: [] }, "2026-11-29");
  assert.equal(b, "## 다음에 확인할 것\n- a\n\n## 근거\n- 작업 세션 1건\n\n우사기가 2026-11-29 작업 기록(세션·커밋·실험)으로 정리");
});

test("draftWeek(notionTick): 일요일 연구노트를 만든 뒤 지난주 보고서·연구노트를 주제별로 묶은 주간 초안", async () => {
  const store = new Store(":memory:");
  const key = "/r/poly2msgleaks";
  store.upsertNode("notion-topics", "notion-topics", "노션 주제", { list: T }, new Date(at("2026-11-30T09:00:00")).toISOString());
  store.upsertNode("note-report:2026-11-24", "note-report", "d", { summary: [], projects: { [key]: ["Q7 52/100 확인"], "/r/usagi": ["알림 고침"] }, next: [] });
  store.upsertNode("note-report:2026-11-29", "note-report", "d", { summary: [], projects: {}, next: ["Q10 원인 확인"], final: true });
  store.upsertNode("notion-draft:note:2026-11-24:p", "notion-draft", "t", { kind: "note", day: "2026-11-24", topic: "Poly2MsgLeaks", target: "ds", title: "Q7과 Q10 분리", summary: "", body: "", status: "written", url: "https://www.notion.so/n1", due: "" }, new Date(at("2026-11-25T09:00:00")).toISOString());
  let prompt = "";
  const answer = { summary: "Poly2MsgLeaks 리버털 수치 확정", overview: ["Q7 52/100 복구 확인"], topics: [{ i: 0, lines: ["Q7 단계 복구 52건 확인"] }], next: ["Q10 실패 원인 분석"] };
  const execFile: ExecFileLike = async (_f, _a, o) => { prompt = String(o?.input); return { stdout: `{"type":"item.completed","item":{"type":"agent_message","text":${JSON.stringify(JSON.stringify(answer))}}}\n`, stderr: "" }; };
  const cfg = { brain: { provider: "codex" }, models: { general: "x" }, onboarded: true, notion: { token: "t", records: "rec", weekly: "ds-week", topics: {} } } as any;
  const made: string[][] = [];
  await notionTick(cfg, store, { ...empty, day: "2026-11-29" }, { fetch: fakeNotion({}).f, onDrafts: (ids) => made.push(ids), brain: { codex: { execFile, commandExists: () => true }, exists: () => true }, now: () => at("2026-11-30T09:00:00") });
  assert.deepEqual(made, [["notion-draft:week:2026-11-23"]]);
  assert.match(prompt, /"topic":"Poly2MsgLeaks"/);
  assert.match(prompt, /"topic":"usagi"/, "주제가 없는 레포는 폴더 이름으로");
  const w = draftViews(store, at("2026-11-30T09:00:00")).find((d) => d.kind === "week")!;
  assert.equal(w.title, "2026-11-23 ~ 2026-11-29 주간 기록");
  assert.equal(w.target, "ds-week");
  assert.match(w.body, /### Poly2MsgLeaks\n- Q7 단계 복구 52건 확인\n- 연구노트 \[Q7과 Q10 분리\]\(https:\/\/www.notion.so\/n1\)/);
  assert.match(w.body, /## 다음 주에 확인할 것\n- Q10 실패 원인 분석/);
});

test("codexModel: Claude 이름(경량 모델 기본값·Claude Code 에서 넘어온 설정)은 Codex 에 안 넘긴다", async () => {
  const { codexModel } = await import("./providers.ts");
  assert.equal(codexModel({ models: { general: "gpt-6.1-terra" } } as any), "gpt-6.1-terra");
  assert.equal(codexModel({ models: { general: "gpt-6.1-terra" } } as any, "claude-haiku-5-5"), undefined);
  assert.equal(codexModel({ models: { general: "claude-opus-5-5" } } as any), undefined);
});

test("reportDay: 끝난 날 재료가 낮에 쓴 보고서와 같으면 뇌 없이 final 만 → 노션 연구노트가 그 날을 만든다", async () => {
  const { reportDay } = await import("./research-note.ts");
  const store = new Store(":memory:");
  const n: DayNote = { ...empty, sessions: [{ project: "/r/poly2msgleaks", items: [{ title: "결과 보기", tool: "Codex", turns: 3, files: 0, result: "52/100 확인" }] }] };
  let calls = 0;
  const answer = { summary: ["52/100 확인"], experiments: [], projects: [{ i: 0, lines: ["결과 확인"] }], next: [] };
  const execFile: ExecFileLike = async () => { calls++; return { stdout: `{"type":"item.completed","item":{"type":"agent_message","text":${JSON.stringify(JSON.stringify(answer))}}}\n`, stderr: "" }; };
  const cfg = { brain: { provider: "codex" }, models: { general: "x" }, onboarded: true } as any;
  const deps = { codex: { execFile, commandExists: () => true }, exists: () => true };
  await reportDay(cfg, store, n, deps, at("2026-11-29T19:00:00"));
  assert.equal(calls, 1);
  assert.equal(store.node("note-report:2026-11-29")!.props.final, undefined);
  assert.equal(await reportDay(cfg, store, n, deps, at("2026-11-30T01:00:00")), null);
  assert.equal(calls, 1, "같은 재료면 뇌를 다시 부르지 않는다");
  assert.equal(store.node("note-report:2026-11-29")!.props.final, true);
});

test("notionTick: 월요일을 건너뛰어도 그 다음 날 지난주 주간 기록을 만든다", async () => {
  const store = new Store(":memory:");
  store.upsertNode("notion-topics", "notion-topics", "노션 주제", { list: T }, new Date(at("2026-12-01T09:00:00")).toISOString());
  store.upsertNode("note-report:2026-11-24", "note-report", "d", { summary: [], projects: { "/r/poly2msgleaks": ["Q7 확인"] }, next: [] });
  const answer = { summary: "s", overview: ["Q7 확인"], topics: [{ i: 0, lines: ["Q7 확인"] }], next: [] };
  const execFile: ExecFileLike = async () => ({ stdout: `{"type":"item.completed","item":{"type":"agent_message","text":${JSON.stringify(JSON.stringify(answer))}}}\n`, stderr: "" });
  const cfg = { brain: { provider: "codex" }, models: { general: "x" }, onboarded: true, notion: { token: "t", records: "rec", weekly: "ds-week", topics: {} } } as any;
  const made: string[][] = [];
  await notionTick(cfg, store, { ...empty, day: "2026-11-30" }, { fetch: fakeNotion({}).f, onDrafts: (ids) => made.push(ids), brain: { codex: { execFile, commandExists: () => true }, exists: () => true }, now: () => at("2026-12-01T09:00:00") });
  assert.deepEqual(made, [["notion-draft:week:2026-11-23"]]);
});
