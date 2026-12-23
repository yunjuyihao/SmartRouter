import type { GatewayKeyView, GatewayStatusView, KeyPatch } from '@shared/types';

/** 已在界面上显示、还在等服务器确认的 Key 改动：Key ID → 改动（seq 区分同一把 Key 的先后几次点击） */
export type KeyEdits = Record<string, { seq: number; patch: KeyPatch }>;

/** 点了立即显示：把还没确认的改动盖在服务器给出的列表上。自动刷新拿回来的旧状态不会把它盖掉。 */
export function withEdits(status: GatewayStatusView | undefined, edits: KeyEdits | undefined): GatewayStatusView | undefined {
  if (!status?.keys || !edits) return status;
  return {
    ...status,
    keys: status.keys.map((k) => {
      const patch = edits[k.id]?.patch;
      if (!patch) return k;
      return {
        ...k,
        ...(patch.note !== undefined ? { note: patch.note } : {}),
        ...(patch.providers !== undefined ? { providers: patch.providers } : {}),
        ...(patch.revoked !== undefined ? { revokedAt: patch.revoked ? (k.revokedAt ?? Date.now()) : null } : {}),
      };
    }),
  };
}

/** 同一把 Key 前一次改动还没确认又改了一次：合在一起显示。 */
export function addEdit(edits: KeyEdits | undefined, keyId: string, seq: number, patch: KeyPatch): KeyEdits {
  return { ...edits, [keyId]: { seq, patch: { ...edits?.[keyId]?.patch, ...patch } } };
}

/** 这次改动有结果了（成功或失败）。之后又点过的话，继续显示后面那次的。 */
export function dropEdit(edits: KeyEdits | undefined, keyId: string, seq: number): KeyEdits | undefined {
  if (edits?.[keyId]?.seq !== seq) return edits;
  const { [keyId]: _done, ...rest } = edits;
  return rest;
}

/** 服务器确认后返回的这把 Key 写回列表，不用重新拉整个列表。 */
export function applyKey(status: GatewayStatusView | undefined, updated: GatewayKeyView): GatewayStatusView | undefined {
  if (!status?.keys) return status;
  return { ...status, keys: status.keys.map((k) => (k.id === updated.id ? { ...k, note: updated.note, revokedAt: updated.revokedAt, ...(updated.providers ? { providers: updated.providers } : {}) } : k)) };
}
