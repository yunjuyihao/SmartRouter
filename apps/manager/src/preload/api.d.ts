import type { ManagerApi } from '../shared/types';

declare global {
  interface Window {
    claudefans: ManagerApi;
  }
}

export {};
