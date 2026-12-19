import { describe, expect, it } from 'vitest';
import { capContextWindow } from '../src/server.js';

describe('context window shown to clients', () => {
  const page = (provider: string, total: number) => ({ messages: [{ provider, kind: 'text' }], tokenUsage: { used: 120_000, total } });
  it('caps a Claude session at the auto-compact window, leaving Codex and smaller windows alone', () => {
    expect((capContextWindow(page('claude', 1_000_000), 300_000) as { tokenUsage: { total: number; used: number } }).tokenUsage).toEqual({ used: 120_000, total: 300_000 });
    expect(capContextWindow(page('claude', 200_000), 300_000)).toEqual(page('claude', 200_000));
    expect(capContextWindow(page('codex', 400_000), 300_000)).toEqual(page('codex', 400_000));
    expect(capContextWindow(page('claude', 1_000_000), undefined)).toEqual(page('claude', 1_000_000));
    expect(capContextWindow({ messages: [] }, 300_000)).toEqual({ messages: [] });
  });
});
