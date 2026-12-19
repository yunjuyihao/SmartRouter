// 把需要在服务器上执行的脚本嵌入网关（网关打包后是单个文件）。修改 vps 下的这些脚本后运行：pnpm embed
import { readFileSync, writeFileSync } from 'node:fs';
const read = (path) => readFileSync(new URL('../../../' + path, import.meta.url), 'utf8');
const usage = read('vps/probes/claude_usage.py');
const hook = read('vps/gateway/interject_hook.py');
writeFileSync(
  new URL('../src/embedded.ts', import.meta.url),
  `// 自动生成，请勿手改：来自 vps/probes/claude_usage.py、vps/gateway/interject_hook.py（scripts/embed.mjs）\n` +
    `export const CLAUDE_USAGE_PY = ${JSON.stringify(usage)};\n` +
    `export const INTERJECT_HOOK_PY = ${JSON.stringify(hook)};\n`,
);
