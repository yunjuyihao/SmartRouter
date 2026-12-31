import { contextBridge, ipcRenderer } from 'electron';
import type { ClientApi, ConnState, Frame } from '../shared/types';

const on = <T>(channel: string, listener: (value: T) => void) => {
  const handler = (_e: unknown, value: T) => listener(value);
  ipcRenderer.on(channel, handler);
  return () => {
    ipcRenderer.off(channel, handler);
  };
};
const invoke = (channel: string, ...args: unknown[]) => ipcRenderer.invoke(channel, ...args);

const api: ClientApi = {
  platform: 'desktop',
  keys: {
    current: () => invoke('keys:current'),
    list: () => invoke('keys:list'),
    set: (ticket, name) => invoke('keys:set', ticket, name),
    use: (id) => invoke('keys:use', id),
    remove: (id) => invoke('keys:remove', id),
  },
  conn: {
    connect: () => invoke('conn:connect'),
    installHostControl: () => invoke('conn:installHostControl'),
    disconnect: () => invoke('conn:disconnect'),
    state: () => invoke('conn:state'),
    onState: (listener) => on<ConnState>('conn:state', listener),
  },
  api: {
    me: () => invoke('api:me'),
    projects: () => invoke('api:projects'),
    createProject: (name, folder) => invoke('api:createProject', name, folder),
    setFolder: (projectId, folder) => invoke('api:setFolder', projectId, folder),
    renameProject: (projectId, displayName) => invoke('api:renameProject', projectId, displayName),
    deleteProject: (projectId) => invoke('api:deleteProject', projectId),
    usage: (days) => invoke('api:usage', days),
    quota: (refresh) => invoke('api:quota', refresh),
    refreshQuota: () => invoke('api:refreshQuota'),
    pickAndUpload: () => invoke('api:pickAndUpload'),
    uploadBytes: (name, type, data) => invoke('api:uploadBytes', name, type, data),
    assetImage: (path) => invoke('api:assetImage', path),
    replyImage: (sessionId, path, known) => invoke('api:replyImage', sessionId, path, known),
    pickFolder: () => invoke('api:pickFolder'),
    sessions: (projectId, offset) => invoke('api:sessions', projectId, offset),
    createSession: (projectId, provider) => invoke('api:createSession', projectId, provider),
    providers: () => invoke('api:providers'),
    sessionProvider: (sessionId) => invoke('api:sessionProvider', sessionId),
    history: (sessionId, page) => invoke('api:history', sessionId, page),
    renameSession: (sessionId, summary) => invoke('api:renameSession', sessionId, summary),
    archiveSession: (sessionId) => invoke('api:archiveSession', sessionId),
    models: (provider) => invoke('api:models', provider),
    search: (q) => invoke('api:search', q),
    interjections: (sessionId) => invoke('api:interjections', sessionId),
    running: () => invoke('api:running'),
    scheduled: (sessionId) => invoke('api:scheduled', sessionId),
    schedule: (sessionId, content, scheduledFor, options) => invoke('api:schedule', sessionId, content, scheduledFor, options),
    cancelScheduled: (sessionId, id) => invoke('api:cancelScheduled', sessionId, id),
  },
  settings: {
    get: () => invoke('settings:get'),
    set: (patch) => invoke('settings:set', patch),
  },
  app: {
    hideToTray: () => invoke('window:hideToTray'),
    onOpenSession: (listener) => on<string>('app:openSession', listener),
    setTitles: (list) => ipcRenderer.send('chat:titles', list),
    writeRichClipboard: (data) => invoke('clipboard:writeRich', data),
    openDiagnostics: () => invoke('app:openDiagnostics'),
    relaunch: () => invoke('app:relaunch'),
  },
  chat: {
    watch: (sessionId) => ipcRenderer.send('chat:watch', sessionId),
    unwatch: (sessionId) => ipcRenderer.send('chat:unwatch', sessionId),
    send: (sessionId, content, options) => invoke('chat:send', sessionId, content, options),
    abort: (sessionId) => ipcRenderer.send('chat:abort', sessionId),
    stopTask: (sessionId, taskId) => ipcRenderer.send('chat:stopTask', sessionId, taskId),
    interject: (sessionId, content) => invoke('chat:interject', sessionId, content),
    sendNow: (sessionId, content, options) => invoke('chat:sendNow', sessionId, content, options),
    answer: (answer) => ipcRenderer.send('chat:answer', answer),
    onFrame: (listener) => on<Frame>('chat:frame', listener),
  },
};

contextBridge.exposeInMainWorld('claudefans', api);
contextBridge.exposeInMainWorld('claudefansWindow', {
  setChrome: (color: string, symbol: string, bg: string) => ipcRenderer.send('window:chrome', { color, symbol, bg }),
});
// 系统网络恢复时让主进程立即重连
(globalThis as unknown as { addEventListener(type: string, fn: () => void): void }).addEventListener('online', () => ipcRenderer.send('net:online'));
