import { BarChartOutlined, ClaudeFilled, ClockCircleOutlined, DesktopOutlined, EditOutlined, FolderOpenOutlined, GeminiFilled, KeyOutlined, LoadingOutlined, MenuFoldOutlined, MoonOutlined, MoreOutlined, OpenAIOutlined, PlusOutlined, ReloadOutlined, RightOutlined, SettingOutlined, SunOutlined } from '@ant-design/icons';
import { Alert, App as AntApp, Button, Dropdown, Input, Modal, Segmented, Select, Space, Tooltip, Typography, type MenuProps } from 'antd';
import { IconTip } from './IconTip';
import { useKeyList, useSwitchKey } from './KeyManager';
import { useEffect, useRef, useState } from 'react';
import type { ConnState, Me, Project, Provider, ProviderOption, QuotaView, RunningSession, SearchResult, SessionSummary, UsageTotals } from '@shared/types';
import { tokens, yuan } from './UsagePanel';
import { useTheme } from '../theme';
import { cleanError, resetText, untilText } from '../util';

/** 构建时写入的版本号（electron.vite.config.ts、手机端 vite.config.ts 的 define） */
declare const __APP_VERSION__: string;

const cf = window.claudefans;
/** 手机：没有本机远程控制，项目不绑定本机文件夹 */
const mobile = cf.platform === 'mobile';

const CONN: Record<ConnState['status'], { text: string; color: string }> = {
  connected: { text: '已连接', color: '#6a9f5b' },
  connecting: { text: '连接中', color: '#d9a441' },
  reconnecting: { text: '重连中', color: '#d9a441' },
  disconnected: { text: '未连接', color: '#9b968a' },
};
/** short：侧边栏底部和连接状态排在同一行时用的短字，完整说法在悬停提示里 */
const HOST: Record<string, { text: string; short: string; color: string }> = {
  ready: { text: '本机远程控制已就绪', short: '本机就绪', color: '#6a9f5b' },
  preparing: { text: '本机远程控制准备中', short: '本机准备中', color: '#d9a441' },
  installing: { text: '正在安装本机远程控制', short: '本机安装中', color: '#d9a441' },
  'needs-install': { text: '本机远程控制未安装', short: '本机未安装', color: '#d1604a' },
  failed: { text: '本机远程控制不可用', short: '本机不可用', color: '#d1604a' },
  offline: { text: '本机远程控制等待连接', short: '本机待连接', color: '#9b968a' },
};

const CLAUDE_ONLY: ProviderOption[] = [{ id: 'claude', label: 'Claude Code', ready: true }];

/** 新建对话时可选的类型；连上后问一次网关（Codex、Antigravity 登录状态可能变，每次重新连上都再问） */
function useProviders(online: boolean): ProviderOption[] {
  const [list, setList] = useState<ProviderOption[]>(CLAUDE_ONLY);
  useEffect(() => {
    if (!online) return;
    let cancelled = false;
    cf.api.providers().then((l) => !cancelled && setList(l.length ? l : CLAUDE_ONLY), () => undefined);
    return () => {
      cancelled = true;
    };
  }, [online]);
  return list;
}

/** 对话类型图标：Claude 用 Claude 标志，Codex 用 OpenAI 标志，Antigravity 用 Gemini 标志（旧网关不报类型的按 Claude） */
export function ProviderIcon({ provider, className }: { provider?: Provider; className?: string }) {
  // className：放进菜单时 antd 会补上菜单图标的样式（间距）
  const extra = className ? ' ' + className : '';
  if (provider === 'codex') return <OpenAIOutlined className={'provider-icon codex' + extra} aria-label="Codex" />;
  if (provider === 'agy') return <GeminiFilled className={'provider-icon agy' + extra} aria-label="Antigravity" />;
  return <ClaudeFilled className={'provider-icon claude' + extra} aria-label="Claude" />;
}

/** 列表里对话的类型（旧网关不报类型的按 Claude） */
export const providerOf = (value?: string): Provider => (value === 'codex' || value === 'agy' ? value : 'claude');

export const sessionTitle = (s: SessionSummary) => (s.title || s.summary || '新对话').replace(/\s+/g, ' ').slice(0, 80);

interface Props {
  conn: ConnState;
  projects: Project[];
  active: { projectId: string; sessionId: string } | null;
  onOpen(target: { projectId: string; sessionId: string } | null): void;
  onRefresh(): void;
  onManageKeys(): void;
  onUsage(): void;
  onSettings(): void;
  onCollapse(): void;
  onScheduled(): void;
}

/** 文本输入弹窗：项目改名、对话改名共用 */
function useRename() {
  const { modal } = AntApp.useApp();
  return (title: string, initial: string, save: (v: string) => Promise<unknown>) => {
    let value = initial;
    modal.confirm({
      title,
      icon: null,
      content: <Input autoFocus defaultValue={initial} maxLength={64} onChange={(e) => (value = e.target.value)} />,
      okText: '保存',
      onOk: () => (value.trim() && value.trim() !== initial ? save(value.trim()) : undefined),
    });
  };
}

export function Sidebar({ conn, projects, active, onOpen, onRefresh, onManageKeys, onUsage, onSettings, onCollapse, onScheduled }: Props) {
  const { message, modal } = AntApp.useApp();
  const { resolved, setMode } = useTheme();
  const rename = useRename();
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  /** 每个项目额外加载的较早对话 */
  const [older, setOlder] = useState<Record<string, { sessions: SessionSummary[]; hasMore: boolean }>>({});
  const loadOlder = async (p: Project) => {
    const shown = (p.sessions?.length ?? 0) + (older[p.projectId]?.sessions.length ?? 0);
    try {
      const page = await cf.api.sessions(p.projectId, shown);
      setOlder((o) => {
        const prev = o[p.projectId]?.sessions ?? [];
        const seen = new Set([...(p.sessions ?? []), ...prev].map((s) => s.id));
        const fresh = (page.sessions ?? []).filter((s) => !seen.has(s.id));
        return { ...o, [p.projectId]: { sessions: [...prev, ...fresh], hasMore: Boolean(page.hasMore) && fresh.length > 0 } };
      });
    } catch (e) {
      message.error(cleanError(e));
    }
  };
  // 项目列表刷新后，已加载的较早对话随之清空重新计算
  useEffect(() => setOlder({}), [projects]);

  // 电脑客户端：名称搜索旁边是 Key 快速切换（手机只有一把 Key，仍是内容搜索）
  const keyList = useKeyList(conn);
  const switchKey = useSwitchKey(conn);
  // 搜索（照搬 smarttree）：名称在本地过滤；内容交给服务器上 CloudCLI 的全文搜索，停止输入 250ms 后查询
  const [search, setSearch] = useState('');
  const [contentSearch, setContentSearch] = useState('');
  const [contentMatches, setContentMatches] = useState<SearchResult[] | null>(null);
  const [searchError, setSearchError] = useState(false);
  useEffect(() => {
    let cancelled = false;
    setContentMatches(null);
    setSearchError(false);
    const q = contentSearch.trim();
    if (!q) return;
    if (q.length < 2) {
      setContentMatches([]);
      return;
    }
    const timer = setTimeout(() => {
      cf.api.search(q).then(
        (r) => !cancelled && setContentMatches(r),
        () => {
          if (!cancelled) {
            setSearchError(true);
            setContentMatches([]);
          }
        },
      );
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [contentSearch, projects]);
  const nameQ = search.trim().toLocaleLowerCase();
  const contentOn = contentSearch.trim().length > 0;
  /** 每个项目要显示的对话；null 表示整个项目被过滤掉 */
  const visible = (p: Project): Array<SessionSummary & { snippet?: string }> | null => {
    let list: Array<SessionSummary & { snippet?: string }> = [...(p.sessions ?? []), ...(older[p.projectId]?.sessions ?? [])];
    if (contentOn) {
      const hits = contentMatches?.find((r) => r.projectId === p.projectId)?.sessions ?? [];
      const byId = new Map(hits.map((h) => [h.sessionId, h.snippet]));
      const known = new Set(list.map((x) => x.id));
      list = list.filter((x) => byId.has(x.id)).map((x) => ({ ...x, snippet: byId.get(x.id) }));
      // 命中但还没加载进列表的较早对话也显示出来
      for (const h of hits) if (!known.has(h.sessionId)) list.push({ id: h.sessionId, summary: '较早的对话', snippet: h.snippet } as SessionSummary & { snippet?: string });
      if (!list.length) return null;
    }
    if (nameQ && !p.displayName.toLocaleLowerCase().includes(nameQ)) {
      list = list.filter((x) => sessionTitle(x).toLocaleLowerCase().includes(nameQ));
      if (!list.length) return null;
    }
    return list;
  };
  const filtering = Boolean(nameQ) || contentOn;
  const contentCount = contentMatches?.reduce((n, r) => n + r.sessions.length, 0) ?? 0;
  const [creating, setCreating] = useState(false);
  const [projectName, setProjectName] = useState('');
  const [projectFolder, setProjectFolder] = useState('');
  const [projectProvider, setProjectProvider] = useState<Provider>('claude');
  const online = conn.status === 'connected';
  const quota = useQuota(online);
  // 正在工作的项目（有对话在运行，或这一轮结束后还有后台任务）：项目名后面转圈。
  // 旧网关不报项目 ID 时，按已加载的对话列表找所在项目
  const all = useRunning(online);
  const running = all.filter((r) => !r.queued);
  /** 消息还在排队的对话：对话名旁边显示小时钟 */
  const queuedIds = new Set(all.filter((r) => r.queued).map((r) => r.sessionId));
  // 正在干活的对话：对话名旁边转圈；干完变绿点，打开看过后消失
  const working = new Set(running.map((r) => r.sessionId));
  const finished = useFinished(running, online, conn.keyId, active?.sessionId);
  const c = CONN[conn.status];
  const host = conn.host ?? { state: 'offline' as const };
  const h = HOST[host.state] ?? HOST.offline!;

  const act = async (fn: () => Promise<unknown>, ok?: string) => {
    try {
      await fn();
      if (ok) message.success(ok);
      onRefresh();
    } catch (e) {
      message.error(cleanError(e));
    }
  };

  const newChat = (projectId: string, provider?: Provider) =>
    act(async () => {
      const { sessionId } = await cf.api.createSession(projectId, provider);
      onOpen({ projectId, sessionId });
    });
  // 新对话可选 Claude Code、Codex 或 Antigravity（旧网关只有 Claude，就不出选择）；类型在新建时定下，之后不能改
  const providers = useProviders(online);
  const choose = providers.length > 1;
  const providerItems = (projectId: string): NonNullable<MenuProps['items']> =>
    providers.map((pv) => ({
      key: `new-${pv.id}`,
      icon: <ProviderIcon provider={pv.id} />,
      label: pv.ready ? pv.label : <Tooltip title={pv.reason} placement="right">{pv.label}（不可用）</Tooltip>,
      disabled: !pv.ready,
      onClick: () => void newChat(projectId, pv.id),
    }));

  const pick = async () => {
    const folder = await cf.api.pickFolder();
    if (!folder) return;
    setProjectFolder(folder);
    if (!projectName.trim()) setProjectName(folder.split(/[\\/]/).filter(Boolean).pop()?.slice(0, 64) ?? '');
  };

  const createProject = () =>
    act(async () => {
      const project = await cf.api.createProject(projectName, mobile ? undefined : projectFolder);
      setCreating(false);
      setProjectName('');
      setProjectFolder('');
      const provider = choose && providers.find((pv) => pv.id === projectProvider)?.ready ? projectProvider : 'claude';
      setProjectProvider('claude');
      const { sessionId } = await cf.api.createSession(project.projectId, provider === 'claude' ? undefined : provider);
      onOpen({ projectId: project.projectId, sessionId });
    });

  const projectMenu = (p: Project): MenuProps['items'] => [
    choose
      ? { key: 'new', icon: <PlusOutlined />, label: '新对话', children: providerItems(p.projectId) }
      : { key: 'new', icon: <PlusOutlined />, label: '新对话', onClick: () => void newChat(p.projectId) },
    { key: 'rename', icon: <EditOutlined />, label: '重命名', onClick: () => rename('重命名项目', p.displayName, (v) => act(() => cf.api.renameProject(p.projectId, v), '已重命名')) },
    mobile ? null : {
      key: 'folder',
      icon: <FolderOpenOutlined />,
      label: p.localFolder ? '更换本机文件夹' : '选择本机文件夹',
      onClick: async () => {
        const folder = await cf.api.pickFolder();
        if (folder) void act(() => cf.api.setFolder(p.projectId, folder), '已绑定本机文件夹');
      },
    },
    { type: 'divider' },
    {
      key: 'delete',
      danger: true,
      label: '删除项目',
      onClick: () =>
        modal.confirm({
          title: `删除项目“${p.displayName}”？`,
          content: '项目会从列表中移除（在 CloudCLI 中归档）。服务器和你电脑上的文件、已有的对话记录都不会被删除。',
          okText: '删除',
          okButtonProps: { danger: true },
          onOk: () =>
            act(async () => {
              await cf.api.deleteProject(p.projectId);
              if (active?.projectId === p.projectId) onOpen(null);
            }, '已删除'),
        }),
    },
  ];

  const sessionMenu = (p: Project, s: SessionSummary): MenuProps['items'] => [
    { key: 'rename', icon: <EditOutlined />, label: '重命名', onClick: () => rename('重命名对话', sessionTitle(s), (v) => act(() => cf.api.renameSession(s.id, v), '已重命名')) },
    {
      key: 'delete',
      danger: true,
      label: '删除对话',
      onClick: () =>
        modal.confirm({
          title: '删除这个对话？',
          content: '对话会从列表中移除（在 CloudCLI 中归档），对话记录仍保留在服务器上。',
          okText: '删除',
          okButtonProps: { danger: true },
          onOk: () =>
            act(async () => {
              await cf.api.archiveSession(s.id);
              if (active?.sessionId === s.id) onOpen(null);
            }, '已删除'),
        }),
    },
  ];

  const stop = (e: React.MouseEvent) => e.stopPropagation();
  const [aboutOpen, setAboutOpen] = useState(false);

  return (
    <>
    <div className="sidebar">
      <div className="sidebar-head">
        <IconTip title="关于" placement="bottom">
          <div className="brand clickable" role="button" onClick={() => setAboutOpen(true)}>Smart<span>Router</span></div>
        </IconTip>
        <span className="sidebar-tools">
          <IconTip title="收起侧栏" placement="bottom">
            <button className="icon-btn" aria-label="收起侧栏" onClick={onCollapse}><MenuFoldOutlined /></button>
          </IconTip>
          <IconTip title="设置" placement="bottom">
            <button className="icon-btn" aria-label="设置" onClick={onSettings}><SettingOutlined /></button>
          </IconTip>
          <IconTip title="刷新" placement="bottom">
            <button className="icon-btn" aria-label="刷新" disabled={!online} onClick={onRefresh}><ReloadOutlined /></button>
          </IconTip>
        </span>
      </div>
      <div className={`new-btn${online ? '' : ' disabled'}`} onClick={() => setCreating(true)}>
        <PlusOutlined /> 新建项目
      </div>
      <div className="sidebar-searches">
        <Input className="project-search" placeholder="搜索名称" aria-label="搜索对话名称" allowClear value={search} onChange={(e) => setSearch(e.target.value)} />
        {cf.keys.list ? (
          <div className="key-switch">
            <Select
              variant="borderless"
              size="small"
              aria-label="切换 Key"
              placeholder="切换 Key"
              value={keyList.current ?? undefined}
              options={keyList.keys.map((k) => ({ value: k.id, label: k.name }))}
              notFoundContent="点左下角的“Key”添加"
              popupMatchSelectWidth={false}
              onChange={(id: string) => {
                const k = keyList.keys.find((x) => x.id === id);
                if (k && id !== keyList.current) void switchKey(k);
              }}
            />
          </div>
        ) : (
          <Input className="project-search" placeholder="搜索内容" aria-label="搜索对话内容" allowClear value={contentSearch} disabled={!online} onChange={(e) => setContentSearch(e.target.value)} />
        )}
      </div>
      {contentOn && (
        <span role="status" className="search-status">
          {contentSearch.trim().length < 2 ? '至少输入 2 个字' : searchError ? '内容搜索失败，请重试' : contentMatches === null ? '正在搜索…' : `内容匹配 ${contentCount} 个对话`}
        </span>
      )}
      <div className="sidebar-body">
        {projects.length > 0 && <div className="section-label">项目</div>}
        {projects.length === 0 && online && <div className="more-hint" style={{ paddingLeft: 8 }}>还没有项目。点“新建项目”，选择你电脑上的一个文件夹开始。</div>}
        {projects.map((p) => {
          const list = visible(p);
          if (!list) return null;
          // 搜索时自动展开有命中的项目
          const open = filtering || !collapsed[p.projectId];
          return (
            <div className="project" key={p.projectId}>
              <div className="row project-row" onClick={() => setCollapsed((c2) => ({ ...c2, [p.projectId]: open }))}>
                <RightOutlined className={`chevron${open ? ' open' : ''}`} />
                <span className="row-text" title={p.localFolder ?? '未绑定本机文件夹'}>{p.displayName}</span>
                <span className="row-actions" onClick={stop}>
                  {choose ? (
                    <Dropdown menu={{ items: providerItems(p.projectId) }} trigger={['click']} disabled={!online}>
                      <span><IconTip title="新对话"><button className="icon-btn" style={{ padding: '0 6px' }} disabled={!online}><PlusOutlined /></button></IconTip></span>
                    </Dropdown>
                  ) : (
                    <IconTip title="新对话"><button className="icon-btn" style={{ padding: '0 6px' }} disabled={!online} onClick={() => void newChat(p.projectId)}><PlusOutlined /></button></IconTip>
                  )}
                  <Dropdown menu={{ items: projectMenu(p) }} trigger={['click']}><button className="icon-btn" style={{ padding: '0 6px' }}><MoreOutlined /></button></Dropdown>
                </span>
              </div>
              {open && (
                <div className="sessions">
                  {list.map((s) => (
                    <div key={s.id} className={`row session-row${active?.sessionId === s.id ? ' active' : ''}`} onClick={() => onOpen({ projectId: p.projectId, sessionId: s.id })}>
                      <ProviderIcon provider={providerOf(s.provider)} />
                      <span className="row-text" title={s.snippet ?? sessionTitle(s)}>
                        {sessionTitle(s)}
                        {s.snippet && <span className="row-snippet">{s.snippet}</span>}
                      </span>
                      {working.has(s.id) ? (
                        <LoadingOutlined className="session-working" aria-label="正在工作" />
                      ) : queuedIds.has(s.id) ? (
                        <IconTip title="排队中，轮到后自动开始"><ClockCircleOutlined className="session-working session-queued" aria-label="排队中" /></IconTip>
                      ) : finished.has(s.id) ? (
                        <IconTip title="已完成，还没查看"><span className="session-done" aria-label="已完成" /></IconTip>
                      ) : null}
                      <span className="row-actions" onClick={stop}>
                        <Dropdown menu={{ items: sessionMenu(p, s) }} trigger={['click']}><button className="icon-btn" style={{ padding: '0 6px', height: 22 }}><MoreOutlined /></button></Dropdown>
                      </span>
                    </div>
                  ))}
                  {(() => {
                    const loaded = (p.sessions?.length ?? 0) + (older[p.projectId]?.sessions.length ?? 0);
                    const total = p.sessionMeta?.total ?? loaded;
                    const more = older[p.projectId] ? older[p.projectId]!.hasMore : Boolean(p.sessionMeta?.hasMore);
                    return !filtering && more && total > loaded ? (
                      <div className="more-hint clickable" onClick={() => void loadOlder(p)}>加载较早的对话（还有 {total - loaded} 个）</div>
                    ) : null;
                  })()}
                </div>
              )}
            </div>
          );
        })}
      </div>
      <div className="sidebar-foot">
        <div className="foot-status">
        {/* 连接状态和本机远程控制排在一行 */}
        <div className="status-row">
          <Tooltip title={conn.error} placement="right">
            <span className="status-line">
              <span className="status-dot" style={{ background: c.color }} />
              <span className="text">{c.text}{conn.status === 'reconnecting' && conn.attempts ? `（第 ${conn.attempts} 次）` : ''}{conn.outbox ? ` · ${conn.outbox} 条待确认` : ''}</span>
            </span>
          </Tooltip>
          {!mobile && (
            <Tooltip title={<>{h.text}{host.message ? <div>{host.message}</div> : host.state === 'ready' ? <div>服务器可以通过 SSH 操作这台电脑上的项目文件夹</div> : null}</>} placement="right">
              <span className="status-line">
                <span className="status-dot" style={{ background: h.color }} />
                <span className="text"><DesktopOutlined /> {h.short}</span>
              </span>
            </Tooltip>
          )}
        </div>
        {conn.status === 'disconnected' && conn.error && <div className="status-sub">{conn.error}</div>}
        {!mobile && host.state === 'needs-install' && <HostInstall message={host.message} />}
        {mobile && <BackgroundHint />}
        {online && quota.q && <Quota q={quota.q} />}
        {online && <TodayUsage onOpen={onUsage} codex={providers.some((pv) => pv.id === 'codex')} agy={providers.some((pv) => pv.id === 'agy')} />}
        {online && <ServerLoad providers={providers} />}
        </div>
        {/* 左下角：主题、Key、用量 */}
        <div className="foot-buttons">
          <IconTip title={resolved === 'dark' ? '切换到浅色主题' : '切换到深色主题'}>
            <button className="icon-btn" onClick={() => setMode(resolved === 'dark' ? 'light' : 'dark')}>{resolved === 'dark' ? <SunOutlined /> : <MoonOutlined />}</button>
          </IconTip>
          <button className="icon-btn" onClick={onManageKeys}><KeyOutlined /> Key</button>
          <button className="icon-btn" onClick={onUsage} disabled={!online}><BarChartOutlined /> 用量</button>
          <button className="icon-btn" onClick={onScheduled} disabled={!online}><ClockCircleOutlined /> 定时</button>
          {online && (
            <IconTip title="查询最新额度（Claude、Codex、Antigravity 一起查，结果会同步给所有人）">
              <button className="icon-btn" aria-label="查询最新额度" disabled={quota.checking} onClick={() => void quota.check()}>
                {quota.checking ? <LoadingOutlined /> : <ReloadOutlined />}
              </button>
            </IconTip>
          )}
        </div>
      </div>
    </div>
      <Modal open={creating} title="新建项目" okText="创建" onOk={() => void createProject()} onCancel={() => setCreating(false)} okButtonProps={{ disabled: !projectName.trim() || (!mobile && !projectFolder) }} destroyOnHidden>
        <Space direction="vertical" style={{ width: '100%' }}>
          {!mobile && <Button icon={<FolderOpenOutlined />} onClick={() => void pick()}>{projectFolder ? '重新选择本机文件夹' : '选择本机文件夹'}</Button>}
          {!mobile && projectFolder && <Typography.Text code>{projectFolder}</Typography.Text>}
          <Input placeholder={mobile ? '项目名称' : '项目名称（默认取文件夹名）'} value={projectName} maxLength={64} onChange={(e) => setProjectName(e.target.value)} onPressEnter={() => void createProject()} />
          {choose && (
            <div>
              <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 6 }}>第一个对话使用</Typography.Text>
              <Segmented
                block
                value={projectProvider}
                onChange={(v) => setProjectProvider(v as Provider)}
                options={providers.map((pv) => ({
                  value: pv.id,
                  disabled: !pv.ready,
                  label: (
                    <Tooltip title={pv.ready ? undefined : pv.reason}>
                      <span className="provider-option"><ProviderIcon provider={pv.id} /> {pv.label}{pv.ready ? '' : '（不可用）'}</span>
                    </Tooltip>
                  ),
                }))}
              />
            </div>
          )}
        </Space>
        <Typography.Paragraph type="secondary" style={{ marginTop: 8 }}>
          {mobile
            ? '项目只有这把 Key 能看到。在电脑客户端上给它绑定本机文件夹后，也能操作你电脑上的文件。'
            : '服务器会把这个文件夹当作项目根目录，通过本机远程控制在你的电脑上读写文件、运行命令。项目只有这把 Key 能看到。'}
        </Typography.Paragraph>
      </Modal>
      <Modal open={aboutOpen} title="关于" footer={null} onCancel={() => setAboutOpen(false)} width={400} centered>
        <Typography.Title level={4} style={{ marginTop: 4 }}>SmartRouter v{__APP_VERSION__}</Typography.Title>
        <p>作者：云居一号</p>
        <p style={{ marginBottom: 0 }}>希望大家都可以用上或者帮助别人用上最纯正的AI模型，记得推荐给其他人哦！</p>
      </Modal>
    </>
  );
}

function HostInstall({ message: detail }: { message?: string }) {
  const { message } = AntApp.useApp();
  const install = async () => {
    try {
      await cf.conn.installHostControl();
      message.success('本机远程控制已安装');
    } catch (e) {
      message.error(cleanError(e));
    }
  };
  return (
    <Alert
      type="warning"
      showIcon
      style={{ fontSize: 12 }}
      message="需要安装本机远程控制"
      description={
        <>
          <div>{detail}</div>
          <div style={{ marginTop: 4 }}>安装一个只监听本机、只接受网关密钥的 SSH 服务，需要管理员确认一次。</div>
          <Button size="small" type="primary" style={{ marginTop: 8 }} onClick={() => void install()}>安装</Button>
        </>
      }
    />
  );
}

/** 安卓：后台运行没放行（受电池优化限制）时提示，放行后自动消失。放行后系统才不会在后台断开连接。 */
function BackgroundHint() {
  const bg = cf.background;
  const check = () => {
    try {
      return bg ? bg.allowed() : true;
    } catch {
      return true;
    }
  };
  const [allowed, setAllowed] = useState(check);
  useEffect(() => {
    if (allowed || !bg) return;
    // 系统弹窗或设置页返回后重新检查
    const timer = setInterval(() => setAllowed(check()), 2_000);
    return () => clearInterval(timer);
  }, [allowed]);
  if (allowed || !bg) return null;
  return (
    <Alert
      type="warning"
      showIcon
      style={{ margin: '6px 0', fontSize: 12 }}
      message="后台运行还没放行"
      description={
        <>
          <div>切到别的应用后，系统可能会断开与服务器的连接。</div>
          <Space size={6} style={{ marginTop: 6 }}>
            <Button size="small" type="primary" onClick={() => bg.request()}>允许后台运行</Button>
            <Button size="small" onClick={() => bg.settings()}>应用设置</Button>
          </Space>
          <div style={{ marginTop: 6 }}>小米、华为、荣耀、OPPO、vivo 等手机，还要在"应用设置"里把耗电设为"无限制"，并打开"自启动"。</div>
        </>
      }
    />
  );
}

/**
 * 刚干完活、还没打开看过的对话（对话名旁边显示绿点）：在运行列表里消失的对话记为"已完成"，打开后清掉。
 * 掉线时运行列表会清空，不算完成。按 Key 记在本机，重启客户端后还在。
 */
function useFinished(running: RunningSession[], online: boolean, keyId: string | null, activeId: string | undefined): Set<string> {
  const storeKey = keyId ? `claudefans.finished.${keyId}` : '';
  const read = (): string[] => {
    try {
      const v = storeKey ? JSON.parse(localStorage.getItem(storeKey) ?? '[]') : [];
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
    } catch {
      return [];
    }
  };
  const [done, setDone] = useState<string[]>(read);
  const prev = useRef<Set<string> | null>(null);
  useEffect(() => {
    setDone(read());
    prev.current = null;
  }, [storeKey]);
  const ids = running.map((r) => r.sessionId).sort().join('\n');
  useEffect(() => {
    if (!online) {
      prev.current = null;
      return;
    }
    const now = new Set(ids ? ids.split('\n') : []);
    const ended = prev.current ? [...prev.current].filter((id) => !now.has(id) && id !== activeId) : [];
    prev.current = now;
    // 又开始干活的对话去掉绿点
    setDone((d) => {
      const next = [...d.filter((id) => !now.has(id)), ...ended.filter((id) => !d.includes(id))];
      return next.length === d.length && next.every((id, i) => id === d[i]) ? d : next;
    });
  }, [ids, online]);
  useEffect(() => {
    if (activeId) setDone((d) => (d.includes(activeId) ? d.filter((id) => id !== activeId) : d));
  }, [activeId]);
  useEffect(() => {
    try {
      if (storeKey) localStorage.setItem(storeKey, JSON.stringify(done.slice(-200)));
    } catch {
      /* 本机存储不可用时只在内存里记 */
    }
  }, [done, storeKey]);
  return new Set(done);
}

/** 这把 Key 正在运行的对话：每 6 秒问一次网关（窗口在后台时不问）；开始、结束这类事件到来时稍后立即补问一次。 */
function useRunning(online: boolean): RunningSession[] {
  const [list, setList] = useState<RunningSession[]>([]);
  useEffect(() => {
    if (!online) {
      setList([]);
      return;
    }
    let alive = true;
    let soon: ReturnType<typeof setTimeout> | undefined;
    const load = () => void cf.api.running().then((r) => alive && setList(r), () => undefined);
    load();
    const timer = setInterval(() => document.visibilityState === 'visible' && load(), 6_000);
    const off = cf.chat.onFrame((f) => {
      if (f.kind !== 'cf_dispatched' && f.kind !== 'cf_queued' && f.kind !== 'complete' && f.kind !== 'cf_canceled' && f.kind !== 'session_upserted') return;
      clearTimeout(soon);
      soon = setTimeout(load, 800);
    });
    const onVisible = () => document.visibilityState === 'visible' && load();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      alive = false;
      clearInterval(timer);
      clearTimeout(soon);
      off();
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [online]);
  return list;
}

/**
 * 这把 Key 今天的用量（按 Claude 官方 API 标准价折算，与"用量"面板一致）。每轮对话结束后、每分钟（窗口在前台时）、
 * 回到前台时各读一次；点击打开用量面板。
 */
function TodayUsage({ onOpen, codex: hasCodex, agy: hasAgy }: { onOpen(): void; codex: boolean; agy: boolean }) {
  const [t, setT] = useState<UsageTotals>();
  /** 今天的 Codex 用量（旧网关没有） */
  const [codex, setCodex] = useState<UsageTotals>();
  /** 今天的 Antigravity 用量（网关 0.35.0 起） */
  const [agy, setAgy] = useState<UsageTotals>();
  useEffect(() => {
    let alive = true;
    let soon: ReturnType<typeof setTimeout> | undefined;
    const load = () =>
      void cf.api.usage(1).then((s) => {
        if (!alive) return;
        setT(s.today);
        setCodex(s.codex?.today);
        setAgy(s.agy?.today);
      }, () => undefined);
    load();
    const timer = setInterval(() => document.visibilityState === 'visible' && load(), 60_000);
    // 一轮结束时最后一条记录可能还没写完：稍等再读
    const off = cf.chat.onFrame((f) => {
      if (f.kind !== 'complete' && f.kind !== 'cf_canceled') return;
      clearTimeout(soon);
      soon = setTimeout(load, 1500);
    });
    const onVisible = () => document.visibilityState === 'visible' && load();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      alive = false;
      clearInterval(timer);
      clearTimeout(soon);
      off();
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);
  if (!t) return null;
  const sum = (x: UsageTotals) => x.input + x.output + x.cacheRead + x.cacheWrite;
  // 服务器上有 Codex（Antigravity），或今天用过：与 Claude 并排，否则只有 Claude
  const showCodex = Boolean(codex) && (hasCodex || Boolean(codex?.requests));
  const showAgy = Boolean(agy) && (hasAgy || Boolean(agy?.requests));
  const vendors = [showCodex ? 'Codex 按 OpenAI 的价格' : '', showAgy ? 'Antigravity 里的 Gemini 模型按 Google、Claude 模型按 Anthropic 的价格' : ''].filter(Boolean);
  const detail = (label: string, x: UsageTotals) => (
    <div>
      {label}：{yuan(x.costCny)} · {tokens(sum(x))} tokens · {x.requests} 次
    </div>
  );
  return (
    <Tooltip
      placement="right"
      title={
        <>
          <div>这把 Key 今天的用量，按官方 API 标准价折算（1 美元 = 7 元）{vendors.length ? `，Claude 按 Anthropic 的价格，${vendors.join('，')}` : ''}。点击查看明细</div>
          {detail('Claude', t)}
          {showCodex && codex && detail('Codex', codex)}
          {showAgy && agy && detail('Antigravity', agy)}
        </>
      }
    >
      <button type="button" className="today-usage" onClick={onOpen} aria-label="今日用量">
        <span className="tu-item">
          <ProviderIcon provider="claude" />
          {yuan(t.costCny)}
        </span>
        {showCodex && codex && (
          <span className="tu-item">
            <ProviderIcon provider="codex" />
            {yuan(codex.costCny)}
          </span>
        )}
        {showAgy && agy && (
          <span className="tu-item">
            <ProviderIcon provider="agy" />
            {yuan(agy.costCny)}
          </span>
        )}
      </button>
    </Tooltip>
  );
}

/** 整台服务器现在有几个对话在运行 / 并发上限（网关 0.43.0 起；更早的网关不显示）。窗口在前台时每 6 秒读一次，对话开始、结束时补读。 */
function ServerLoad({ providers }: { providers: ProviderOption[] }) {
  const [me, setMe] = useState<Me>();
  useEffect(() => {
    let alive = true;
    let soon: ReturnType<typeof setTimeout> | undefined;
    const load = () => void cf.api.me().then((v) => alive && setMe(v), () => undefined);
    load();
    const timer = setInterval(() => document.visibilityState === 'visible' && load(), 6_000);
    const off = cf.chat.onFrame((f) => {
      if (f.kind !== 'cf_dispatched' && f.kind !== 'cf_queued' && f.kind !== 'complete' && f.kind !== 'cf_canceled') return;
      clearTimeout(soon);
      soon = setTimeout(load, 800);
    });
    const onVisible = () => document.visibilityState === 'visible' && load();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      alive = false;
      clearInterval(timer);
      clearTimeout(soon);
      off();
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);
  const b = me?.byProvider;
  if (!me || !b) return null;
  const max: Record<Provider, number> = { claude: me.limits.total, codex: me.limits.codexTotal ?? me.limits.total, agy: me.limits.agyTotal ?? me.limits.total };
  const shown = providers.filter((pv) => pv.ready && b[pv.id]);
  if (!shown.length) return null;
  return (
    <Tooltip
      placement="right"
      title={
        <>
          <div>这台服务器上所有人正在运行的对话数 / 最多同时运行数，满了要排队</div>
          {shown.map((pv) => (
            <div key={pv.id}>{pv.label}：运行 {b[pv.id].active}/{max[pv.id]}{b[pv.id].queued ? ` · 排队 ${b[pv.id].queued}` : ''}</div>
          ))}
        </>
      }
    >
      <div className="server-load">
        {shown.map((pv) => (
          <span key={pv.id} className={'tu-item' + (b[pv.id].active >= max[pv.id] ? ' full' : '')}>
            <ProviderIcon provider={pv.id} />
            {b[pv.id].active}/{max[pv.id]}
          </span>
        ))}
        <span className="sl-label">在用</span>
      </div>
    </Tooltip>
  );
}

/** 侧边栏里的短写法：300 → 5h、10080 → 周 */
function shortWindow(mins: number | undefined, fallback: string) {
  if (!mins) return fallback;
  if (mins === 7 * 1440) return '周';
  if (mins % 1440 === 0) return `${mins / 1440}天`;
  if (mins % 60 === 0) return `${mins / 60}h`;
  return `${mins}m`;
}

/** 额度窗口的名称：按窗口长度（分钟）显示，没给长度时用 fallback */
function windowLabel(mins: number | undefined, fallback: string) {
  if (!mins) return fallback;
  if (mins === 7 * 1440) return '本周';
  if (mins % 1440 === 0) return `${mins / 1440} 天`;
  if (mins % 60 === 0) return `${mins / 60} 小时`;
  return `${mins} 分钟`;
}

const PLAN_NAMES: Record<string, string> = { plus: 'Plus', pro: 'Pro', prolite: 'Pro Lite', team: 'Team', business: 'Business', enterprise: 'Enterprise', edu: 'Edu', go: 'Go', free: 'Free' };

/**
 * 服务器上 Claude、Codex 与 Antigravity 订阅的剩余额度。网关不自动查询：有人点"查询额度"（这里右边的按钮，或管理端的刷新）时
 * 几家一起查一次，结果推给所有在线客户端，管理端读网关状态时也会拿到。本机每 5 分钟读一次网关缓存的最近结果作为兜底。
 * 服务器上没有 Codex / Antigravity（或网关较旧）时不显示对应的行，样子与以前相同。
 */
function useQuota(online: boolean) {
  const { message } = AntApp.useApp();
  const [q, setQ] = useState<QuotaView>();
  const [checking, setChecking] = useState(false);
  const check = async () => {
    if (checking) return;
    setChecking(true);
    try {
      const v = await cf.api.refreshQuota();
      setQ(v);
      if (v.state !== 'available' || v.stale) message.warning('Claude 额度查询失败：' + (v.reason ?? '原因未知'));
      if (v.codex?.stale) message.warning('Codex 额度查询失败：' + (v.codex.reason ?? '原因未知'));
      if (v.agy?.stale) message.warning('Antigravity 额度查询失败：' + (v.agy.reason ?? '原因未知'));
    } catch (e) {
      message.error('额度查询失败：' + cleanError(e));
    } finally {
      setChecking(false);
    }
  };
  const [attempt, tick] = useState(0);
  useEffect(() => {
    if (!online) return;
    let alive = true;
    const load = (refresh = false) => cf.api.quota(refresh).then((v) => alive && setQ(v), () => undefined);
    void load();
    const off = cf.chat.onFrame((frame) => {
      if (frame.kind === 'cf_quota' && frame.quota && typeof frame.quota === 'object') setQ(frame.quota as QuotaView);
    });
    const timer = setInterval(() => void load(), 5 * 60_000);
    // 窗口重新回到前台时补一次（睡眠、托盘期间定时器可能被节流）
    const onVisible = () => document.visibilityState === 'visible' && void load();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      alive = false;
      off();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [online]);
  const c = q?.codex;
  const g = q?.agy;
  // 越过重置时间而数值还是重置前采样的：到点 1 分钟后强制刷新，失败则每 30 秒重试，直到拿到重置后的数值
  const after = (at: number | undefined, list: Array<number | undefined>) => list.filter((t): t is number => typeof t === 'number' && t > (at ?? Infinity));
  const pending = [...after(q?.at, [q?.fiveHourResetsAt, q?.sevenDayResetsAt]), ...after(c?.state === 'available' ? c.at : undefined, [c?.primaryResetsAt, c?.secondaryResetsAt]), ...after(g?.state === 'available' ? g.at : undefined, (g?.groups ?? []).flatMap((x) => [x.fiveHourResetsAt, x.weeklyResetsAt]))];
  const nextReset = pending.length ? Math.min(...pending) : undefined;
  useEffect(() => {
    if (nextReset === undefined) return;
    const delay = Math.max(30_000, nextReset - Date.now() + 60_000);
    if (delay > 2 ** 31 - 1) return;
    const timer = setTimeout(() => {
      tick((n) => n + 1);
      void cf.api.quota(true).then(setQ, () => undefined);
    }, delay);
    return () => clearTimeout(timer);
  }, [nextReset, q?.at, c?.at, g?.at, attempt]);
  return { q, checking, check };
}

/** 侧边栏额度条（数据与刷新按钮在 useQuota；刷新按钮放在左下角"定时"右边） */
function Quota({ q }: { q: QuotaView }) {
  const c = q.codex;
  /** 已过重置时间但还没拿到新数值：额度必然已恢复，先按满额显示 */
  const passed = (at: number, resetsAt?: number) => typeof resetsAt === 'number' && resetsAt <= Date.now() && at < resetsAt;
  /** 一小段：短名称 + 血条 + 剩余百分比（重置时间在悬停提示里） */
  const bar = (at: number, label: string, used?: number, resetsAt?: number) => {
    const reset = passed(at, resetsAt);
    const left = reset ? 100 : used === undefined ? undefined : Math.max(0, Math.min(100, Math.round(100 - used)));
    const color = left === undefined ? 'transparent' : left > 50 ? '#6a9f5b' : left > 20 ? '#d9a441' : '#d1604a';
    return (
      <span className="quota-meter">
        <span className="qm-label">{label}</span>
        <span className="quota-bar"><i style={{ width: `${left ?? 0}%`, background: color }} /></span>
        <span className="qm-pct">{left === undefined ? '—' : `${left}%`}</span>
      </span>
    );
  };
  const resetLine = (at: number, label: string, resetsAt?: number) => (resetsAt ? <div>{label}：{resetText(resetsAt)} · {new Date(resetsAt).toLocaleString()} · {passed(at, resetsAt) ? '已重置，正在刷新' : untilText(resetsAt)}</div> : null);
  const claude = (
    <Tooltip
      placement="right"
      title={
        q.state === 'available' ? (
          <>
            <div>服务器上 Claude 订阅的剩余额度 · {new Date(q.at).toLocaleTimeString()} 采样</div>
            {q.stale && <div>最近一次查询失败：{q.reason ?? '原因未知'}，可以点右边的按钮再查一次</div>}
            {resetLine(q.at, '5 小时额度重置', q.fiveHourResetsAt)}
            {resetLine(q.at, '本周额度重置', q.sevenDayResetsAt)}
          </>
        ) : (
          q.reason
        )
      }
    >
      <div className="quota-line">
        <ProviderIcon provider="claude" />
        {bar(q.at, '5h', q.fiveHourUsed, q.fiveHourResetsAt)}
        {bar(q.at, '周', q.sevenDayUsed, q.sevenDayResetsAt)}
      </div>
    </Tooltip>
  );
  const codex = c && (() => {
    const primary = windowLabel(c.primaryWindowMins, '5 小时');
    const secondary = windowLabel(c.secondaryWindowMins, '本周');
    const plan = c.plan ? `（${PLAN_NAMES[c.plan] ?? c.plan}）` : '';
    return (
      <Tooltip
        placement="right"
        title={
          c.state === 'available' ? (
            <>
              <div>服务器上 Codex{plan}订阅的剩余额度 · {new Date(c.at).toLocaleTimeString()} 采样</div>
              {c.stale && <div>最近一次查询失败：{c.reason ?? '原因未知'}，可以点右边的按钮再查一次</div>}
              {resetLine(c.at, `${primary}额度重置`, c.primaryResetsAt)}
              {resetLine(c.at, `${secondary}额度重置`, c.secondaryResetsAt)}
            </>
          ) : (
            c.reason ?? 'Codex 额度暂不可用'
          )
        }
      >
        <div className="quota-line">
          <ProviderIcon provider="codex" />
          {c.state !== 'available' && <span className="qm-na">暂不可用</span>}
          {c.state === 'available' && (c.primaryUsed !== undefined || c.primaryResetsAt !== undefined) && bar(c.at, shortWindow(c.primaryWindowMins, '5h'), c.primaryUsed, c.primaryResetsAt)}
          {c.state === 'available' && (c.secondaryUsed !== undefined || c.secondaryResetsAt !== undefined) && bar(c.at, shortWindow(c.secondaryWindowMins, '周'), c.secondaryUsed, c.secondaryResetsAt)}
        </div>
      </Tooltip>
    );
  })();
  const g = q.agy;
  // Antigravity：按模型分组（Gemini、Claude and GPT），每组一行
  const agy = g && (g.state !== 'available' || !g.groups?.length ? (
    <Tooltip placement="right" title={g.reason ?? 'Antigravity 额度暂不可用'}>
      <div className="quota-line">
        <ProviderIcon provider="agy" />
        <span className="qm-na">暂不可用</span>
      </div>
    </Tooltip>
  ) : (
    g.groups.map((x) => (
      <Tooltip
        key={x.name}
        placement="right"
        title={
          <>
            <div>服务器上 Antigravity 的 {x.name} 模型剩余额度 · {new Date(g.at).toLocaleTimeString()} 采样</div>
            {g.stale && <div>最近一次查询失败：{g.reason ?? '原因未知'}，可以点右边的按钮再查一次</div>}
            {resetLine(g.at, '5 小时额度重置', x.fiveHourResetsAt)}
            {resetLine(g.at, '本周额度重置', x.weeklyResetsAt)}
          </>
        }
      >
        <div className="quota-line">
          <ProviderIcon provider="agy" />
          <span className="qm-group">{x.name.replace(/ and /g, '/')}</span>
          {bar(g.at, '5h', x.fiveHourUsed, x.fiveHourResetsAt)}
          {bar(g.at, '周', x.weeklyUsed, x.weeklyResetsAt)}
        </div>
      </Tooltip>
    ))
  ));
  return (
    <div className="quota-groups">
      {claude}
      {codex}
      {agy}
    </div>
  );
}
