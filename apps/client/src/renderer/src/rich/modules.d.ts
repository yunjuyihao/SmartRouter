declare module 'markdown-it-texmath' {
  import type MarkdownIt from 'markdown-it';
  const texmath: MarkdownIt.PluginWithOptions<{ engine: unknown; delimiters?: string | string[]; katexOptions?: Record<string, unknown> }>;
  export default texmath;
}
declare module 'mathml2omml' {
  export function mml2omml(mathml: string | Element): string;
}
