import type { Project } from '@shared/types';

/** 某个对话有了新动静：更新标题，front 时挪到所在项目的最前面（和服务器按最近活动排序一致）。没有变化时返回原来的列表。 */
export function upsertSession(projects: Project[], sessionId: string, summary: string | undefined, front: boolean): Project[] {
  const at = projects.findIndex((p) => p.sessions?.some((s) => s.id === sessionId));
  if (at < 0) return projects;
  const sessions = projects[at]!.sessions!;
  const index = sessions.findIndex((s) => s.id === sessionId);
  const old = sessions[index]!;
  const renamed = Boolean(summary) && summary !== old.summary;
  const move = front && index > 0;
  if (!renamed && !move) return projects;
  const next = renamed ? { ...old, summary } : old;
  const list = move ? [next, ...sessions.filter((s) => s.id !== sessionId)] : sessions.map((s) => (s.id === sessionId ? next : s));
  return projects.map((p, i) => (i === at ? { ...p, sessions: list } : p));
}
