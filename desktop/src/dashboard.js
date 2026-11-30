// 대시보드 패널 뷰모델 — 순수 로직. GET /dashboard 응답을 그리기 좋게 다듬는다.
import { isSafeLink } from './bubbles.js';
import { ellipsize } from './tool-view.js';
import { shapeRules } from './todo-rules.js';
import { PRIORITIES, TODAY_GROUP } from './todos.js';
import { shapeResearchProjects, AI_LABEL } from './research-projects.js';

export const SECTIONS = ['overview', 'todos', 'chat', 'research', 'projects', 'setup', 'settings'];
export const SECTION_LABELS = { setup: '연결 도우미', overview: '개요', todos: '할 일', chat: '채팅', research: '연구', projects: '작업 폴더', settings: '설정' };

// 사이드바 두 묶음: 자주 쓰는 화면(위) · 설정(맨 아래). 연결 도우미는 위쪽 단추로 연다
export const NAV_BOTTOM = ['settings'];
export function navGroups(sections) {
  const main = sections.filter((s) => s !== 'setup' && !NAV_BOTTOM.includes(s));
  return { main, bottom: sections.filter((s) => NAV_BOTTOM.includes(s)) };
}

// 모르는 섹션은 null. 「오늘 할 일」은 할 일에 합쳤다(예전 저장 상태·말풍선 open.section=scrum 도 할 일로). 모델 탭은 설정 › AI 로
export function normalizeSection(s) {
  if (s === 'scrum' || s === 'today') return 'todos';
  if (s === 'models') return 'settings';
  return SECTIONS.includes(s) ? s : null;
}

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

function toMs(iso) {
  if (typeof iso !== 'string' || !iso) return NaN;
  return Date.parse(iso);
}

// "방금", "5분 전", "3시간 전", "어제", "4일 전", 그 이상은 "9월 3일"
export function relativeTime(iso, now = Date.now()) {
  const t = toMs(iso);
  if (!Number.isFinite(t)) return '';
  const d = now - t;
  if (d < MIN) return '방금';
  if (d < HOUR) return `${Math.floor(d / MIN)}분 전`;
  if (d < DAY) return `${Math.floor(d / HOUR)}시간 전`;
  if (d < 2 * DAY) return '어제';
  if (d < 7 * DAY) return `${Math.floor(d / DAY)}일 전`;
  const x = new Date(t);
  return `${x.getMonth() + 1}월 ${x.getDate()}일`;
}

// "14:05" (로컬 시각)
export function clockTime(iso) {
  const t = toMs(iso);
  if (!Number.isFinite(t)) return '';
  const x = new Date(t);
  return `${String(x.getHours()).padStart(2, '0')}:${String(x.getMinutes()).padStart(2, '0')}`;
}

export function priorityHint(p) {
  return (p === 0 ? TODAY_GROUP : PRIORITIES.find((x) => x.value === p))?.hint ?? '';
}

// 우선순위 이름: todos.js PRIORITIES(오늘 꼭·이번 주·나중에·언젠가)
export function priorityLabel(p) {
  return (p === 0 ? TODAY_GROUP : PRIORITIES.find((x) => x.value === p))?.label ?? '기타';
}

const str = (v) => (typeof v === 'string' ? v : '');
const num = (v) => (Number.isFinite(v) && v >= 0 ? v : 0);
const arr = (v) => (Array.isArray(v) ? v : []);

// 할 일을 묶는다: 오늘로 고른 일(todayDate, 묶음 0) → 우선순위 1 → 2 → 3 → 4 백로그 → 기타. 오늘 묶음에 든 일은 아래에 다시 안 나온다.
// 그룹 안 순서는 원래 순서(끌어서 정한 순서 → 들어온 순서). 「나중에」(3)만 마감 가까운 것부터, 날짜 없는 일은 맨 아래(그 안은 원래 순서).
// 오늘 묶음 줄도 priority 는 본래 값 그대로.
export function groupTodos(todos, todayDate = '') {
  const groups = new Map();
  for (const t of arr(todos)) {
    if (!t || typeof t !== 'object' || !str(t.id) || !str(t.title)) continue;
    const p = [1, 2, 3, 4].includes(t.priority) ? t.priority : 9;
    const key = todayDate && t.today === todayDate ? 0 : p;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({
      id: t.id,
      title: t.title,
      source: str(t.source),
      link: str(t.link) && isSafeLink(t.link) ? t.link : null,
      linkRaw: str(t.link), // 편집칸에 보여줄 원래 값
      note: str(t.note),
      userEdited: t.userEdited === true,
      pending: t.pending === true, // 낙관적 반영 중(서버 응답 대기)
      priority: p,
      ...(str(t.due) ? { due: t.due } : {}), // 마감(ISO)
      ...(t.appliedRule && str(t.appliedRule.text) ? { appliedRule: { id: str(t.appliedRule.id), text: t.appliedRule.text } } : {}), // 적용된 할 일 규칙
      ...(str(t.progress) ? { progress: t.progress, progressAt: str(t.progressAt) } : {}), // 어디까지 됐는지(데몬 진행 확인)
      ...(typeof t.doing === 'boolean' ? { doing: t.doing } : {}), // 사용자가 누른 (진행중) 토글
      ...(str(t.today) ? { today: t.today } : {}), // 오늘 할 일로 고른 날(KST)
      ...(t.urgent && typeof t.urgent === 'object' ? { urgent: { list: str(t.urgent.list), high: t.urgent.high === true } } : {}), // 긴급 미리알림(#279)
    });
  }
  return [...groups.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([priority, items]) => ({ priority, label: priorityLabel(priority), hint: priorityHint(priority), items: priority === 3 ? byDue(items) : items }));
}

const dueAt = (t) => (t.due ? Date.parse(t.due) : NaN);
const byDue = (items) => [...items].sort((a, b) => { // sort 는 안정 정렬이라 같은 날·날짜 없음은 원래 순서
  const x = dueAt(a), y = dueAt(b);
  return Number.isNaN(x) || Number.isNaN(y) ? Number.isNaN(x) - Number.isNaN(y) : x - y;
});

// 서버가 준 최근 완료(자동 완료 포함). 자동이면 이유·근거 링크
export function shapeRecentDone(list, now = Date.now()) {
  return arr(list)
    .filter((t) => t && typeof t === 'object' && str(t.id) && str(t.title))
    .map((t) => ({
      id: t.id,
      title: t.title,
      source: str(t.source),
      priority: [1, 2, 3, 4].includes(t.priority) ? t.priority : 2,
      link: str(t.link) && isSafeLink(t.link) ? t.link : null,
      auto: t.doneBy === 'auto',
      skipped: t.skipped === true,
      reason: t.doneBy === 'auto' ? str(t.autoReason) : '',
      evidence: t.doneBy === 'auto' && str(t.autoEvidence) && isSafeLink(t.autoEvidence) ? t.autoEvidence : null,
      doneRel: relativeTime(t.doneAt, now),
    }));
}

// 숨기기/다시 보이기 낙관적 반영: 응답 오기 전 바꾼 값(path → hidden)을 서버 목록 위에 겹친다
export function overlayHidden(projects, pending) {
  if (!Array.isArray(projects)) return projects;
  if (!pending || !pending.size) return projects;
  return projects.map((p) => (p && pending.has(p.path) ? { ...p, hidden: pending.get(p.path) } : p));
}

// 원격 서버 세션의 경로는 「host:/절대경로」 로 온다(데몬 ingest/sessions.ts). 한 글자 접두(C:\\ 같은 드라이브)는 호스트가 아니다.
export function splitHost(path) {
  const m = /^([^\s:/\\]{2,}):(\/.*)$/.exec(path);
  return m ? { host: m[1], dir: m[2] } : { host: '', dir: path };
}

function shapeProject(p, now) {
  const path = str(p.path);
  return {
    name: str(p.name) || '(이름 없음)',
    path, // 숨기기 키 — 접두 포함 원본
    ...splitHost(path), // host: 서버 이름(접두 없으면 ''), dir: 보여줄 경로
    // server: 접두로 서버를 앎 · mac: 이 Mac 에 있음 · unknown: 접두 없는데 이 Mac 에 없음(VS Code 원격 세션 기록 등)
    where: splitHost(path).host ? 'server' : p.onMac === false ? 'unknown' : 'mac',
    lastActive: str(p.lastActive),
    lastActiveRel: relativeTime(p.lastActive, now),
    sessions24h: num(p.sessions24h),
    branch: str(p.branch),
    commitsToday: num(p.commitsToday),
    byResearch: p.hiddenByResearch === true, // 연구 프로젝트에 묶인 폴더 — 묶지 않은 폴더 목록에서 뺀다
    hidden: p.hidden === true, // 패널에서 숨김 — 맨 아래 '숨긴 작업 폴더'에 모은다
    lastTitle: str(p.lastTitle),
    lastPrompt: str(p.lastPrompt),
    recentCommits: arr(p.recentCommits)
      .filter((c) => c && str(c.subject))
      .slice(0, 5)
      .map((c) => ({ sha: str(c.sha).slice(0, 7), subject: c.subject, time: str(c.time), rel: relativeTime(c.time, now) })),
  };
}

// ---- 연결(커넥터) ----
// GET /dashboard 의 connectors: 기능마다 어디서 읽는지(api·mcp·off)와 준비 상태
export const CONNECTOR_CAPS = ['slack', 'calendar', 'mail', 'issues'];
const CONNECTOR_DEFAULT_LABELS = { slack: 'Slack', calendar: '캘린더', mail: '메일', issues: '이슈' };
export const CONNECTOR_MODE_LABELS = { api: '직접', mcp: 'MCP', off: '꺼짐' };

// 모르는 기능·모드나 모양이 이상한 항목은 건너뛴다. 같은 기능이 두 번 오면 앞의 것
export function shapeConnectors(list) {
  const seen = new Set();
  const out = [];
  for (const c of arr(list)) {
    if (!c || typeof c !== 'object' || !CONNECTOR_CAPS.includes(c.cap) || seen.has(c.cap)) continue;
    if (!Object.hasOwn(CONNECTOR_MODE_LABELS, c.mode)) continue;
    seen.add(c.cap);
    const ready = c.mode !== 'off' && c.ready === true;
    out.push({
      cap: c.cap,
      label: str(c.label).trim() || CONNECTOR_DEFAULT_LABELS[c.cap],
      mode: c.mode,
      modeLabel: CONNECTOR_MODE_LABELS[c.mode],
      ready,
      detail: str(c.detail).trim(),
      doc: str(c.doc).trim(), // 안내용 글자(예: docs/connect/slack.md). 링크로 열지 않는다
      ...(c.mode === 'mcp' && /^[\w.@-]{1,64}$/.test(str(c.server)) ? { server: c.server } : {}), // [연결 해제] 뒤 claude mcp remove 안내
    });
  }
  return out;
}

// 개요 「오늘 일정」: GET /dashboard meetings 중 오늘(로컬 날짜)에 시작하는 것, 시작 순. past = 이미 끝남
export function shapeMeetings(list, now = Date.now()) {
  const day = (ms) => new Date(ms).toDateString();
  return arr(list)
    .filter((m) => m && typeof m === 'object' && str(m.subject) && Number.isFinite(toMs(m.start)) && day(toMs(m.start)) === day(now))
    .map((m) => ({
      id: str(m.id), subject: m.subject, time: clockTime(m.start), endTime: clockTime(m.end),
      link: str(m.link) && isSafeLink(m.link) ? m.link : null, past: Number.isFinite(toMs(m.end)) && toMs(m.end) < now, startMs: toMs(m.start),
    }))
    .sort((x, y) => x.startMs - y.startMs);
}

// 개요 「중요 일정」(#279): 데몬 important(이 Mac 의 「중요」 캘린더, 1년 안). D-day 는 이 맥의 날짜로 — 오늘 시작 D-DAY, 전에 시작해 아직 안 끝난 일정은 「진행 중」.
// tone: now(오늘·진행 중) · near(3일 안) · soon(2주 안) · far. 끝이 0시(종일 일정 등)면 그 전날이 마지막 날이라 1ms 빼서 센다
const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];
const dayStart = (ms) => { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };
const dateKo = (ms, now) => { const d = new Date(ms); return `${d.getFullYear() !== new Date(now).getFullYear() ? `${d.getFullYear()}년 ` : ''}${d.getMonth() + 1}월 ${d.getDate()}일 (${WEEKDAYS[d.getDay()]})`; };
export function shapeImportant(list, now = Date.now()) {
  return arr(list)
    .filter((e) => e && str(e.title) && Number.isFinite(toMs(e.start)) && toMs(e.end) > now)
    .map((e) => {
      const start = toMs(e.start), last = toMs(e.end) - 1;
      const days = Math.round((dayStart(start) - dayStart(now)) / DAY);
      const range = dayStart(last) > dayStart(start) ? ` ~ ${dateKo(last, now)}` : e.allDay ? '' : ` · ${clockTime(e.start)}`;
      return {
        id: str(e.id), title: e.title, startMs: start, when: `${dateKo(start, now)}${range}`,
        label: days > 0 ? `D-${days}` : days === 0 ? 'D-DAY' : '진행 중',
        tone: days <= 0 ? 'now' : days <= 3 ? 'near' : days <= 14 ? 'soon' : 'far',
      };
    })
    .sort((a, b) => a.startMs - b.startMs);
}

// 개요 「긴급 미리알림」: 할 일 중 데몬이 긴급으로 표시한 것(urgent). 날짜 이른 순(날짜 없으면 뒤), 같으면 「높음」 먼저
export function urgentTodos(groups) {
  const due = (t) => (t.due ? Date.parse(t.due) : Infinity);
  return groups.flatMap((g) => g.items).filter((t) => t.urgent).sort((a, b) => due(a) - due(b) || b.urgent.high - a.urgent.high);
}

// 연구 카드(#40): 데몬 research(연구 연결이 있을 때만). 작업 한 줄 = 상태 칩 · 이름 @서버 · 시간 글, 채팅에 물어볼 글
const JOB_STATE = {
  running: { label: '도는 중', chip: 'warn' },
  done: { label: '끝', chip: 'ok' },
  failed: { label: '실패', chip: 'err' },
  lost: { label: '끊김', chip: 'err' },
};
export function durationText(sec) {
  const s = Math.max(0, Math.round(num(sec)));
  if (s < 60) return `${s}초`;
  const m = Math.floor(s / 60), h = Math.floor(m / 60);
  if (h >= 48) return `${Math.floor(h / 24)}일`;
  return h ? `${h}시간${m % 60 ? ` ${m % 60}분` : ''}` : `${m}분`;
}
export function shapeResearch(r, now = Date.now()) {
  if (!r || typeof r !== 'object') return null;
  const jobs = arr(r.jobs).filter((j) => j && str(j.id) && str(j.name) && JOB_STATE[j.state]).map((j) => {
    const st = JOB_STATE[j.state];
    const start = num(j.start) * 1000;
    const time = j.state === 'running'
      ? (start ? `${durationText((now - start) / 1000)}째` : '')
      : j.state === 'lost' ? '끝 기록 없이 사라짐'
        : `${relativeTime(j.at, now)} · ${durationText(j.seconds)}${j.state === 'failed' && Number.isInteger(j.code) ? ` · 종료 코드 ${j.code}` : ''}`;
    const where = j.host ? ` @${j.host}` : '';
    return {
      id: j.id, name: j.name, title: str(j.label) || j.name, project: str(j.project), host: str(j.host), state: j.state, forgettable: j.state !== 'running', label: st.label, chip: st.chip, time,
      detail: [str(j.cwd), str(j.cmd)].filter(Boolean).join(' · '),
      files: arr(j.files).filter((f) => str(f)).slice(0, 3),
      ask: j.state === 'running' ? `'${j.name}'${where} 실험 지금 어디까지 왔어? 로그 끝부분 봐 줘.` : `'${j.name}'${where} 실험 결과 정리해 줘.`,
    };
  });
  // 서버별 tmux 세션(작업 확인 ssh 에 실려 옴): 창에서 셸 말고 프로그램이 돌면 「도는 중」, 아니면 「쉬는 중」
  const tm = r.tmux && typeof r.tmux === 'object' ? r.tmux : {};
  const tmux = arr(r.hosts).filter((h) => str(h) && tm[h]).map((host) => ({
    host, rel: relativeTime(tm[host].at, now),
    sessions: arr(tm[host].sessions).filter((x) => x && str(x.name)).map((x) => ({
      name: x.name, title: str(x.label) || x.name, project: str(x.project), running: str(x.running), ai: str(x.ai), label: AI_LABEL[x.ai] ?? (str(x.running) ? `도는 중 (${x.running})` : '쉬는 중'), chip: AI_LABEL[x.ai] ? 'info' : str(x.running) ? 'warn' : '',
      path: str(x.path), time: `${num(x.created) ? `${relativeTime(new Date(num(x.created) * 1000).toISOString(), now)} 만듦` : ''}${num(x.activity) ? ` · 마지막 활동 ${relativeTime(new Date(num(x.activity) * 1000).toISOString(), now)}` : ''}`.replace(/^ · /, ''),
    })),
  }));
  const n = r.note && typeof r.note === 'object' && str(r.note.day) ? r.note : null;
  const y = n?.yesterday && typeof n.yesterday === 'object' ? n.yesterday : null;
  return {
    hosts: arr(r.hosts).filter((h) => str(h)),
    jobs,
    tmux,
    note: n ? { day: n.day, exists: n.exists === true, yesterday: y ? { day: str(y.day), lines: arr(y.lines).filter((l) => str(l)), next: arr(y.next).filter((l) => str(l)) } : null } : null,
    notion: r.notion && typeof r.notion === 'object' ? { drafts: arr(r.notion.drafts).filter((d) => d && str(d.id) && str(d.title) && NOTION_STATUS.includes(d.status)).map(shapeDraft) } : null,
  };
}
// 노션 연구 기록 초안(agent notion-log.ts DraftView): 패널이 쓰는 칸만
const NOTION_STATUS = ['draft', 'written', 'skipped'];
const shapeDraft = (d) => ({
  id: d.id, kind: d.kind === 'week' ? 'week' : 'note', day: str(d.day), title: d.title, status: d.status, due: str(d.due),
  summary: str(d.summary), body: str(d.body), ...(str(d.topic) ? { topic: d.topic } : {}), ...(str(d.type) ? { type: d.type } : {}),
  ...(/^https:\/\//.test(str(d.url)) ? { url: d.url } : {}), ...(str(d.error) ? { error: d.error } : {}), edited: d.edited === true,
});

// GPU 카드(누를 때만 받은 /research/gpu): 서버마다 GPU 한 줄(짧은 이름·사용률·GB·온도) + 그 GPU 에서 도는 프로세스 짧게
const gb = (mib) => `${(num(mib) / 1024).toFixed(1)}`;
export function shortGpuName(name) {
  return str(name).replace(/^NVIDIA\s+/i, '').replace(/^GeForce\s+/i, '').replace(/\s+Server Edition$/i, '').trim() || 'GPU';
}
// "user 01:02:03 /path/to/python -u train.py --lr 3e-4" → { etime, cmd: "python -u train.py --lr 3e-4" }
export function shortProc(who) {
  const [, etime = '', ...rest] = str(who).split(' ');
  const [bin = '', ...args] = rest;
  const cmd = [bin.split('/').pop(), ...args].join(' ').trim();
  return { etime, cmd: ellipsize(cmd, 80) };
}
export function shapeGpu(hosts) {
  return arr(hosts).filter((x) => x && str(x.host)).map((x) => ({
    host: x.host,
    ok: x.ok === true,
    error: str(x.error),
    gpus: arr(x.gpus).map((g) => ({
      idx: str(g.idx), name: shortGpuName(g.name), util: Math.min(100, num(g.util)),
      mem: `${gb(g.memUsed)}/${gb(g.memTotal)} GB`, memPct: num(g.memTotal) ? Math.min(100, Math.round((num(g.memUsed) / num(g.memTotal)) * 100)) : 0,
      temp: num(g.temp),
      procs: arr(x.procs).filter((p) => p && str(p.gpu) === str(g.idx)).map((p) => ({ pid: str(p.pid), mem: `${gb(p.mem)} GB`, ...shortProc(p.who) })),
    })),
  }));
}

// Slack 지시사항 카드(#41): 지시자·고를 후보·아직 정하지 않은 지시. Slack 을 연결하지 않았으면 null
export function shapeDirectives(d, now = Date.now()) {
  if (!d || typeof d !== 'object') return null;
  const person = (p) => p && str(p.id) && /^[UW][A-Z0-9]{2,20}$/.test(p.id);
  return {
    from: arr(d.from).filter(person).map((p) => ({ id: p.id, name: str(p.name) || p.id })),
    candidates: arr(d.candidates).filter(person).map((p) => ({ id: p.id, name: str(p.name) || p.id, count: num(p.count), channel: num(p.channel) })),
    open: arr(d.open).filter((x) => x && /^message:/.test(str(x.id)) && str(x.text)).map((x) => ({
      id: x.id, who: str(x.authorName) || str(x.author), where: x.isDM ? 'DM' : `#${str(x.channelLabel).replace(/^#/, '')}`,
      text: x.text.replace(/\s+/g, ' ').trim(), rel: relativeTime(x.at, now),
      link: str(x.permalink) && isSafeLink(x.permalink) ? x.permalink : null,
    })),
  };
}

// 미리알림 목록 { id, title, label, color }: 같은 이름이 여러 계정에 있으면 이름 뒤에 계정을 붙여 구분한다. color 는 미리알림 앱의 목록 색(#RRGGBB, 없으면 주황)
export function reminderLists(v) {
  const xs = arr(v).filter((x) => x && str(x.id) && str(x.title));
  const dup = (t) => xs.filter((x) => x.title === t).length > 1;
  return xs.map((x) => ({ id: x.id, title: x.title, label: dup(x.title) && str(x.source) ? `${x.title} (${x.source})` : x.title, color: /^#[0-9a-f]{6}$/i.test(str(x.color)) ? x.color : '#FF9500' }));
}

export function shapeDashboard(raw, now = Date.now()) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const all = arr(r.projects).filter((p) => p && typeof p === 'object').map((p) => shapeProject(p, now));
  const projects = all.filter((p) => !p.hidden); // 숨긴 건 집계·목록에서 빼고 따로
  const hiddenProjects = all.filter((p) => p.hidden);
  const b = r.briefing && typeof r.briefing === 'object' ? r.briefing : null;
  const today = r.today && typeof r.today === 'object' ? r.today : null;
  const todayDate = str(today?.date);
  const todoGroups = groupTodos(r.todos, todayDate);
  const groupLen = (p) => todoGroups.find((g) => g.priority === p)?.items.length ?? 0;
  // 열린 할 일 수·배지 = 오늘로 고른 일 + 오늘 꼭 + 이번 주(나중에·언젠가·기타는 뺀다). 오늘 묶음에 든 일은 아래 묶음에 없으니 겹치지 않는다
  const openTodos = groupLen(0) + groupLen(1) + groupLen(2);
  const p1Todos = todoGroups.flatMap((g) => (g.priority <= 1 ? g.items : [])).filter((t) => t.priority === 1).length;
  const proposals = arr(r.proposals)
    .filter((p) => p && str(p.id))
    .map((p) => ({ id: p.id, title: str(p.title), repo: str(p.repo), status: str(p.status) || 'pending', result: str(p.result) }));

  const connectors = shapeConnectors(r.connectors);
  // 오늘 할 일 = 할 일 중 오늘로 고른 것(맨 위 「오늘」 묶음, 낙관적 반영 포함), 끝낸 건 '오늘 끝냄'
  const todayOpen = todoGroups.find((g) => g.priority === 0)?.items ?? [];
  const openIds = new Set(todayOpen.map((t) => t.id));
  const todayDone = arr(today?.items)
    .filter((it) => it && typeof it === 'object' && str(it.id) && str(it.title) && it.done === true && !openIds.has(it.id))
    .map((it) => ({ id: it.id, title: it.title, source: str(it.source), priority: [1, 2, 3, 4].includes(it.priority) ? it.priority : 2, today: todayDate, auto: false, doneRel: '' }));

  return {
    generatedAt: str(r.generatedAt),
    stats: {
      commitsToday: num(r.commitsToday),
      openTodos,
      p1Todos,
      pendingProposals: proposals.filter((p) => p.status === 'pending').length,
    },
    briefing: b ? { at: str(b.at), time: clockTime(b.at), rel: relativeTime(b.at, now), bubble: str(b.bubble), md: str(b.replyMd) } : null,
    projects,
    hiddenProjects,
    todoGroups,
    todoRules: shapeRules(r.todoRules),
    recentDone: shapeRecentDone(r.recentDone, now),
    proposals,
    connectors,
    today: { date: todayDate },
    todayDone,
    meetings: shapeMeetings(r.meetings, now),
    important: shapeImportant(r.important, now),
    reminderLists: reminderLists(r.reminderLists), // 할 일 추가 막대에서 고를 미리알림 목록(미리알림 연결 때만)
    urgent: urgentTodos(todoGroups),
    research: shapeResearch(r.research, now),
    researchProjects: shapeResearchProjects(r.researchProjects, now),
    directives: shapeDirectives(r.directives, now),
  };
}
