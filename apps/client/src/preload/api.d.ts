import type { ClientApi } from '../shared/types';

declare global {
  interface Window {
    claudefans: ClientApi;
    claudefansWindow?: { setChrome(color: string, symbol: string, bg: string): void };
  }
}

export {};
