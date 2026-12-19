import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

/** 侧栏"关于"里显示的版本号：安卓版、iPhone 网页版用手机端自己的版本 */
const define = { __APP_VERSION__: JSON.stringify((JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf8')) as { version: string }).version) };

const alias = {
  '@shared': resolve(__dirname, '../client/src/shared'),
  '@client': resolve(__dirname, '../client/src/renderer/src'),
};

/** 网页版的主屏幕图标（Web App 清单 webapp/manifest.webmanifest 由 vite 随 index.html 一起处理）。 */
function webappFiles(): Plugin {
  return {
    name: 'smartrouter-webapp-files',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'apple-touch-icon.png', source: readFileSync(resolve(__dirname, '../client/resources/icon.png')) });
    },
  };
}

// 界面直接复用电脑客户端的渲染层代码（@client、@shared）。
// - 默认：安卓版，打包进安卓工程的 assets/web；
// - --mode webapp：iPhone 网页版，打包到 dist-webapp，再由网关嵌入（apps/gateway/scripts/embed-web.mjs）。
//   网络与存储换成浏览器实现：把 web/src 里的 './native' 换成 native-browser.ts。
export default defineConfig(({ mode }) =>
  mode === 'webapp'
    ? {
        root: resolve(__dirname, 'webapp'),
        base: './',
        plugins: [
          react(),
          {
            name: 'smartrouter-browser-native',
            enforce: 'pre',
            resolveId(source, importer) {
              if (source === './native' && importer && /[\\/]web[\\/]src[\\/]/.test(importer)) return resolve(__dirname, 'web/src/native-browser.ts');
              return null;
            },
          },
          webappFiles(),
        ],
        resolve: { alias },
        define,
        build: {
          outDir: resolve(__dirname, 'dist-webapp'),
          emptyOutDir: true,
          target: 'es2022',
          chunkSizeWarningLimit: 4000,
        },
      }
    : {
        root: resolve(__dirname, 'web'),
        base: './',
        plugins: [react()],
        resolve: { alias },
        define,
        build: {
          outDir: resolve(__dirname, 'android/app/src/main/assets/web'),
          emptyOutDir: true,
          target: 'es2022',
          chunkSizeWarningLimit: 4000,
        },
      },
);
