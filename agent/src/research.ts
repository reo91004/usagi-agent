// 패널 「연구」 탭(#40·#119): 실험(usagi-run 작업)·서버 tmux 세션·오늘 연구 노트·어제 요약·노션 초안. 연구 쪽 연결(sshHosts·jobHosts·tineGraph·notion)이 없으면 없다.
// 순수하게 로컬 DB·파일만 본다(서버 접속 없음). GPU 는 패널에서 버튼을 누를 때만 따로 가져온다(remote-fs.ts remoteGpu).
import type { Config } from "./config.ts";
import { dayStart, localDay } from "./focus.ts";
import type { TmuxSession } from "./jobs.ts";
import { aiTool, expName, projectOf, type ResearchProject } from "./research-projects.ts";
import { remoteHosts } from "./remote-fs.ts";
import { hasAuto, notePath } from "./research-note.ts";
import { draftViews, type DraftView } from "./notion-log.ts";
import type { Store } from "./store.ts";

export type ResearchJob = {
  id: string; name: string; host?: string; state: "running" | "done" | "failed" | "lost";
  start?: number; seconds?: number; code?: number | null; cwd?: string; cmd?: string; files?: string[]; at: string;
  label: string; project?: string; // 실험 이름 · 속한 연구 프로젝트 key
};
export type Research = {
  hosts: string[];
  jobs: ResearchJob[];
  tmux: Record<string, { at: string; sessions: (TmuxSession & { label: string; project?: string; ai?: string })[] }>; // 서버별 마지막으로 읽은 tmux 세션(작업 확인 ssh 에 실려 옴)
  note?: { day: string; exists: boolean; yesterday?: { day: string; lines: string[]; next: string[] } };
  notion?: { drafts: DraftView[] }; // 노션 연구 기록 초안(notion-log.ts) — config notion 이 있고 설정에서 켰을 때만
};

const strs = (v: unknown, n: number) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, n) : []);
const RECENT = 6; // 끝난 작업은 최근 몇 개만(도는 작업은 다)

export function researchSummary(cfg: Pick<Config, "sshHosts" | "jobHosts" | "tineGraph" | "notion" | "notionWrite">, store: Store, now = new Date(), tmuxIn: Record<string, { at: string; sessions: TmuxSession[] }> = {}, projects: ResearchProject[] = []): Research | undefined {
  const hosts = remoteHosts(cfg);
  const notionOn = !!cfg.notion && cfg.notionWrite !== false; // 설정에서 끄면 초안 칸도 안 보인다
  if (!hosts.length && !cfg.tineGraph && !notionOn) return undefined;
  const all = store.nodesSince("job", new Date(now.getTime() - 3 * 86400e3).toISOString(), 200);
  const shaped = all.map((j): ResearchJob => {
    const p = j.props as Record<string, any>;
    const state = p.running ? "running" : p.lost ? "lost" : p.code !== null && p.code !== undefined && p.code !== 0 ? "failed" : "done";
    const files = strs(p.files, 8);
    return {
      id: j.id, name: j.label, state, at: j.updated, label: expName({ name: j.label, cmd: p.cmd, cwd: p.cwd }),
      ...(projectOf(projects, p.host, p.cwd) ? { project: projectOf(projects, p.host, p.cwd) } : {}),
      ...(p.host ? { host: String(p.host) } : {}), ...(Number(p.start) > 0 ? { start: Number(p.start) } : {}),
      ...(state === "done" || state === "failed" ? { seconds: Number(p.seconds) || 0, code: Number.isInteger(p.code) ? p.code : null } : {}),
      ...(p.cwd ? { cwd: String(p.cwd) } : {}), ...(p.cmd ? { cmd: String(p.cmd) } : {}), ...(files.length ? { files } : {}),
    };
  });
  const jobs = [...shaped.filter((j) => j.state === "running"), ...shaped.filter((j) => j.state !== "running").slice(0, RECENT)];
  const tmux: Research["tmux"] = Object.fromEntries(Object.entries(tmuxIn).map(([host, t]) => [host, {
    at: t.at,
    sessions: t.sessions.map((s) => ({ ...s, label: expName({ tmuxName: s.name, cmd: s.running ?? undefined, cwd: s.path }), ...(aiTool(s.running) ? { ai: aiTool(s.running) } : {}), ...(projectOf(projects, host, s.path) ? { project: projectOf(projects, host, s.path) } : {}) })),
  }]));
  let note: Research["note"];
  if (cfg.tineGraph) {
    const today = localDay(now.getTime());
    const yday = localDay(dayStart(today) - 12 * 3600e3);
    const s = store.node(`note-report:${yday}`);
    const lines = strs(s?.props.summary, 4), next = strs(s?.props.next, 3);
    note = { day: today, exists: hasAuto(notePath(cfg.tineGraph, today)), ...(lines.length || next.length ? { yesterday: { day: yday, lines, next } } : {}) };
  }
  return { hosts, jobs, tmux, ...(note ? { note } : {}), ...(notionOn ? { notion: { drafts: draftViews(store, now.getTime()) } } : {}) };
}

// 패널 「열기」: 그 날짜 저널 파일 경로(우사기 블록이 있을 때만). 날짜 모양이 아니면 거절
export function notePathFor(cfg: Pick<Config, "tineGraph">, day: string): string | null {
  if (!cfg.tineGraph || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const p = notePath(cfg.tineGraph, day);
  return hasAuto(p) ? p : null;
}
