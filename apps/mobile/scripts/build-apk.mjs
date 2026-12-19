// 打安卓安装包：构建网页界面 → 准备签名 → Gradle 打 release APK → 复制到 apps/mobile/release。
// 需要：Android SDK（ANDROID_HOME）与 JDK 17+（JAVA_HOME，Android Studio 自带的 jbr 即可）。
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';

const root = resolve(import.meta.dirname, '..');
const android = join(root, 'android');
const win = process.platform === 'win32';
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: 'inherit', shell: win, ...opts });

// 1) 图标：与电脑客户端相同
const icon = join(android, 'app/src/main/res/mipmap-xxxhdpi/ic_launcher.png');
mkdirSync(join(icon, '..'), { recursive: true });
copyFileSync(resolve(root, '../client/resources/icon.png'), icon);

// 2) 网页界面 → android/app/src/main/assets/web
run('pnpm', ['exec', 'vite', 'build'], { cwd: root });

// 3) SDK 位置与发布签名（密钥库放在仓库之外，首次自动生成）
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || join(homedir(), 'AppData/Local/Android/Sdk');
if (!existsSync(sdk)) throw new Error('找不到 Android SDK，请设置 ANDROID_HOME');
writeFileSync(join(android, 'local.properties'), `sdk.dir=${sdk.replace(/\\/g, '\\\\')}\n`);

const dir = join(homedir(), '.smartrouter');
const jks = join(dir, 'android-release.jks');
const secretFile = join(dir, 'android-release.secret');
mkdirSync(dir, { recursive: true });
if (!existsSync(jks)) {
  const password = randomBytes(18).toString('base64url');
  const keytool = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', win ? 'keytool.exe' : 'keytool') : 'keytool';
  execFileSync(keytool, ['-genkeypair', '-keystore', jks, '-alias', 'smartrouter', '-keyalg', 'RSA', '-keysize', '2048', '-validity', '20000', '-storepass', password, '-keypass', password, '-dname', 'CN=SmartRouter'], { stdio: 'inherit' });
  writeFileSync(secretFile, password);
  console.log('已生成发布签名：' + jks + '（请妥善保管，丢失后无法覆盖安装升级）');
}
const password = readFileSync(secretFile, 'utf8').trim();
writeFileSync(
  join(android, 'keystore.properties'),
  [`storeFile=${jks.replace(/\\/g, '/')}`, `storePassword=${password}`, 'keyAlias=smartrouter', `keyPassword=${password}`, ''].join('\n'),
);

// 4) 打包。本机已有完整的同版本 Gradle（例如以前从镜像下载过）就直接用它，
//    不经 Gradle Wrapper（Wrapper 按下载地址认缓存，地址不同会重新去 services.gradle.org 下载，国内常常连不上）。
function localGradle() {
  const wrapper = readFileSync(join(android, 'gradle/wrapper/gradle-wrapper.properties'), 'utf8');
  const version = /gradle-([\d.]+)-(?:bin|all)\.zip/.exec(wrapper)?.[1];
  if (!version) return null;
  const dists = join(process.env.GRADLE_USER_HOME || join(homedir(), '.gradle'), 'wrapper/dists');
  for (const flavor of ['bin', 'all']) {
    const base = join(dists, `gradle-${version}-${flavor}`);
    if (!existsSync(base)) continue;
    for (const hash of readdirSync(base)) {
      const home = join(base, hash, `gradle-${version}`);
      const bin = join(home, 'bin', win ? 'gradle.bat' : 'gradle');
      if (existsSync(join(base, hash, `gradle-${version}-${flavor}.zip.ok`)) && existsSync(bin)) return bin;
    }
  }
  return null;
}
const gradle = localGradle();
if (gradle) console.log('使用本机已有的 Gradle：' + gradle);
run(gradle ?? (win ? 'gradlew.bat' : './gradlew'), ['--no-daemon', 'assembleRelease'], { cwd: android });

// 5) 复制成品
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const out = join(root, 'release');
mkdirSync(out, { recursive: true });
const target = join(out, `SmartRouter-${version}.apk`);
copyFileSync(join(android, 'app/build/outputs/apk/release/app-release.apk'), target);
console.log('安卓安装包：' + target);
