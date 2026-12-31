import { contextBridge, ipcRenderer } from 'electron';
import type { JobView, ManagerApi, ServerView } from '@shared/types';

const api: ManagerApi = {
  appInfo: () => ipcRenderer.invoke('app:info'),
  listServers: () => ipcRenderer.invoke('fleet:list'),
  addServer: (input) => ipcRenderer.invoke('fleet:add', input),
  removeServer: (id) => ipcRenderer.invoke('fleet:remove', id),
  updateLogin: (id, input) => ipcRenderer.invoke('fleet:updateLogin', id, input),
  trustHostKey: (id, fingerprint) => ipcRenderer.invoke('fleet:trust', id, fingerprint),
  reconnect: (id) => ipcRenderer.invoke('fleet:reconnect', id),
  refresh: (id, task) => ipcRenderer.invoke('fleet:refresh', id, task),
  networkOnline: () => ipcRenderer.send('fleet:networkOnline'),
  ops: {
    inspect: (id) => ipcRenderer.invoke('ops:inspect', id),
    job: (id) => ipcRenderer.invoke('ops:job', id),
    deploy: (id, step, options) => ipcRenderer.invoke('ops:deploy', id, step, options),
    deployAll: (id, steps) => ipcRenderer.invoke('ops:deployAll', id, steps),
    changeAccount: (id, options) => ipcRenderer.invoke('ops:changeAccount', id, options),
    rdp: (id) => ipcRenderer.invoke('ops:rdp', id),
    openCloud: (id) => ipcRenderer.invoke('ops:openCloud', id),
    cloudLogin: (id) => ipcRenderer.invoke('ops:cloudLogin', id),
    ipPolicy: (id, policy) => ipcRenderer.invoke('ops:ipPolicy', id, policy),
    onJob: (listener) => {
      const handler = (_e: unknown, id: string, job: JobView) => listener(id, job);
      ipcRenderer.on('ops:job', handler);
      return () => ipcRenderer.off('ops:job', handler);
    },
  },
  gateway: {
    status: (id) => ipcRenderer.invoke('gateway:status', id),
    install: (id, cloudcli) => ipcRenderer.invoke('gateway:install', id, cloudcli),
    issue: (id, note, name) => ipcRenderer.invoke('gateway:issue', id, note, name),
    updateKey: (id, keyId, patch) => ipcRenderer.invoke('gateway:updateKey', id, keyId, patch),
    deleteKey: (id, keyId) => ipcRenderer.invoke('gateway:deleteKey', id, keyId),
    resetUsage: (id, keyId, provider) => ipcRenderer.invoke('gateway:resetUsage', id, keyId, provider),
    copyKey: (id, keyId) => ipcRenderer.invoke('gateway:copyKey', id, keyId),
    projects: (id) => ipcRenderer.invoke('gateway:projects', id),
    assign: (id, keyId, path) => ipcRenderer.invoke('gateway:assign', id, keyId, path),
    unassign: (id, keyId, path) => ipcRenderer.invoke('gateway:unassign', id, keyId, path),
    setLimits: (id, limits) => ipcRenderer.invoke('gateway:setLimits', id, limits),
    usage: (id, days) => ipcRenderer.invoke('gateway:usage', id, days),
  },
  onServers: (listener) => {
    const handler = (_event: unknown, servers: ServerView[]) => listener(servers);
    ipcRenderer.on('fleet:servers', handler);
    return () => ipcRenderer.off('fleet:servers', handler);
  },
};

contextBridge.exposeInMainWorld('claudefans', api);
