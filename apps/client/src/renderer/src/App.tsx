import { MenuUnfoldOutlined } from '@ant-design/icons';
import { App as AntApp, Button } from 'antd';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AppSettings, ConnState, Project } from '@shared/types';
import { ChatView } from './components/ChatView';
import { KeyManager } from './components/KeyManager';
import { ScheduledOverview } from './components/Schedule';
import { SettingsModal } from './components/SettingsModal';
import { Sidebar, sessionTitle } from './components/Sidebar';
import { UsagePanel } from './components/UsagePanel';
import { installChatCopyHandler } from './rich/copyAsWord';
import { applyFontSettings } from './settings';
import { cleanError } from './util';

const DEFAULT_SHORTCUTS: AppSettings['shortcuts'] = { send: 'Enter', newline: 'Shift+Enter' };
/** 手机：侧栏是从左侧拉出的抽屉，打开对话后自动收起 */
const mobile = window.claudefans.platform === 'mobile';

const cf = window.claudefans;

export function App() {
  const { message } = AntApp.useApp();
  /** 最近连的是哪把 Key：请求回来时 Key 已经换了，就不能再用它的结果 */
  const keyNow = useRef<string | null>(null);
  const [conn, setConn] = useState<ConnState>({ status: 'disconnected', keyId: null, attempts: 0, outbox: 0 });
  const [projects, setProjects] = useState<Project[]>([]);
  const [active, setActive] = useState<{ projectId: string; sessionId: string } | null>(null);
  const [keysOpen, setKeysOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [scheduledOpen, setScheduledOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(mobile);
  const open = useCallback((target: { projectId: string; sessionId: string } | null) => {
    setActive(target);
    if (mobile && target) setSidebarCollapsed(true);
  }, []);
  const [shortcuts, setShortcuts] = useState(DEFAULT_SHORTCUTS);

  // 启动时恢复字号与快捷键；选中消息后 Ctrl+C 与右键复制相同（Markdown + Word 富文本）
  useEffect(() => {
    void cf.settings.get().then((s) => {
      applyFontSettings(s);
      setShortcuts(s.shortcuts);
    });
    return installChatCopyHandler();
  }, []);

  // 把对话标题告诉主进程（完成通知里显示）
  useEffect(() => {
    cf.app.setTitles(projects.flatMap((p) => (p.sessions ?? []).map((x) => [x.id, `${p.displayName} · ${sessionTitle(x)}`] as [string, string])));
  }, [projects]);

  // 点击完成通知：打开对应的对话
  useEffect(
    () =>
      cf.app.onOpenSession((sessionId) => {
        const project = projects.find((p) => p.sessions?.some((x) => x.id === sessionId));
        if (project) open({ projectId: project.projectId, sessionId });
      }),
    [projects],
  );

  useEffect(() => {
    const update = (s: ConnState) => {
      if (s.keyId) keyNow.current = s.keyId;
      setConn(s);
    };
    void cf.conn.state().then(update);
    return cf.conn.onState(update);
  }, []);

  const refresh = useCallback(async () => {
    const key = keyNow.current;
    try {
      const list = await cf.api.projects();
      if (keyNow.current === key) setProjects(list);
    } catch (e) {
      if (keyNow.current === key) message.error(cleanError(e));
    }
  }, [message]);

  // 换了一把 Key：清掉上一把 Key 的项目列表和打开的对话
  const [shownKey, setShownKey] = useState<string | null>(null);
  useEffect(() => {
    if (!conn.keyId || conn.keyId === shownKey) return;
    if (shownKey) {
      setProjects([]);
      setActive(null);
    }
    setShownKey(conn.keyId);
  }, [conn.keyId, shownKey]);
  // 侧栏和用量等窗口按 Key 重建（key=…），上一把 Key 的额度、用量、AI 列表不会留到下一把；
  // 上一把 Key 还没建完的对话，切换后也不再打开
  const keyed = shownKey ?? '';
  const openHere = (target: { projectId: string; sessionId: string } | null) => {
    if (keyNow.current === shownKey) open(target);
  };

  // 连上（含重连）后刷新项目列表
  useEffect(() => {
    if (conn.status === 'connected') void refresh();
    if (conn.status === 'disconnected' && !conn.keyId) {
      setProjects([]);
      setActive(null);
    }
  }, [conn.status, conn.keyId, refresh]);

  return (
    <div className="app-root">
    {mobile ? (
      <div className="mobile-bar">
        <Button type="text" aria-label="打开侧栏" icon={<MenuUnfoldOutlined />} onClick={() => setSidebarCollapsed(false)} />
        <span className="mobile-title">{(() => {
          const x = active && projects.find((p) => p.projectId === active.projectId)?.sessions?.find((y) => y.id === active.sessionId);
          return x ? sessionTitle(x) : 'SmartRouter';
        })()}</span>
      </div>
    ) : (
      <>
    {/* 一体式标题栏：可拖动窗口；右侧留给系统的最小化/最大化/关闭按钮 */}
    <div className="titlebar">
      <span>SmartRouter Client</span>
      <span style={{ flex: 1 }} />
      <Button
        type="text"
        size="small"
        className="titlebar-btn"
        aria-label="隐藏到托盘"
        title="隐藏到托盘"
        onClick={async () => {
          if (!(await cf.app.hideToTray())) message.warning('当前桌面没有托盘图标，无法隐藏窗口');
        }}
      >
        隐藏到托盘
      </Button>
    </div>
      </>
    )}
    <div className="layout">
      {mobile && !sidebarCollapsed && <div className="sidebar-backdrop" onClick={() => setSidebarCollapsed(true)} />}
      {!mobile && sidebarCollapsed && <Button className="sidebar-expand" type="text" aria-label="展开侧栏" title="展开侧栏" icon={<MenuUnfoldOutlined />} onClick={() => setSidebarCollapsed(false)} />}
      {!sidebarCollapsed && <Sidebar
        key={keyed}
        conn={conn}
        projects={projects}
        active={active}
        onOpen={openHere}
        onRefresh={() => void refresh()}
        onManageKeys={() => setKeysOpen(true)}
        onUsage={() => setUsageOpen(true)}
        onSettings={() => setSettingsOpen(true)}
        onCollapse={() => setSidebarCollapsed(true)}
        onScheduled={() => setScheduledOpen(true)}
      />}
      <div className="main">
        {active && conn.keyId && conn.keyId === shownKey ? (
          <ChatView key={active.sessionId} sessionId={active.sessionId} project={projects.find((p) => p.projectId === active.projectId)} conn={conn} shortcuts={shortcuts} onChanged={() => void refresh()} />
        ) : (
          <div className="empty-hint">
            <div className="big">SmartRouter</div>
            <div>{conn.status === 'connected' ? '在左侧选择一个对话，或新建项目开始。' : mobile ? '点左上角的按钮打开侧栏，再点左下角的“Key”，粘贴管理端签发的 Key 连接服务器。' : '点左下角的“Key”，粘贴管理端签发的 Key 连接服务器。'}</div>
          </div>
        )}
      </div>
      <KeyManager open={keysOpen} conn={conn} onClose={() => setKeysOpen(false)} />
      <UsagePanel key={`usage-${keyed}`} open={usageOpen} onClose={() => setUsageOpen(false)} />
      <ScheduledOverview key={`scheduled-${keyed}`} open={scheduledOpen} projects={projects} onClose={() => setScheduledOpen(false)} onOpenSession={openHere} />
      <SettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} onSaved={(s) => setShortcuts(s.shortcuts)} />
    </div>
    </div>
  );
}
