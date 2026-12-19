package io.github.smartrouter.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.webkit.WebView;
import java.text.SimpleDateFormat;
import java.util.ArrayDeque;
import java.util.Date;
import java.util.Locale;

/**
 * 卡死诊断（部分华为鸿蒙手机打开即卡住，开发者手上没有真机）：
 * - 页面每秒经 NativeBridge.beat 报一次"还活着"和启动走到哪一步；脚本报错经 NativeBridge.report 记下来；
 * - 原生层正在执行的同步调用（安全存储等）记下名称与开始时间；
 * - 后台线程每 2 秒检查一次主线程：卡住超过 5 秒就把主线程的调用栈存下来，下次打开时显示（主线程卡住时弹不出对话框）。
 * 诊断文字由 MainActivity 用原生对话框显示，不依赖网页。
 */
final class Diag {
  private Diag() {}

  static final long STARTED = SystemClock.elapsedRealtime();
  static volatile long lastBeat = 0;
  static volatile String stage = "（页面还没报到）";
  static volatile String inflightOp = null;
  static volatile long inflightSince = 0;
  private static final ArrayDeque<String> errors = new ArrayDeque<>();
  private static final SimpleDateFormat TIME = new SimpleDateFormat("HH:mm:ss", Locale.ROOT);

  static void beat(String s) {
    lastBeat = SystemClock.elapsedRealtime();
    if (s != null && !s.isEmpty()) stage = s;
  }

  static synchronized void error(String message) {
    if (message == null || message.isEmpty()) return;
    if (message.length() > 400) message = message.substring(0, 400) + "…";
    errors.addLast(TIME.format(new Date()) + " " + message);
    while (errors.size() > 12) errors.removeFirst();
  }

  private static synchronized String errorsText() {
    if (errors.isEmpty()) return "（无）";
    StringBuilder b = new StringBuilder();
    for (String e : errors) b.append("\n- ").append(e);
    return b.toString();
  }

  private static String seconds(long ms) {
    return String.format(Locale.ROOT, "%.1f 秒", ms / 1000.0);
  }

  /** 诊断文字（主线程调用：要读 WebView 的 UA）。 */
  static String report(Context context, WebView web, String reason) {
    long now = SystemClock.elapsedRealtime();
    StringBuilder b = new StringBuilder();
    b.append("原因：").append(reason);
    b.append("\n启动后：").append(seconds(now - STARTED));
    b.append("\n页面进度：").append(stage);
    b.append("\n页面上次报到：").append(lastBeat == 0 ? "从未" : seconds(now - lastBeat) + "前");
    String op = inflightOp;
    b.append("\n进行中的原生调用：").append(op == null ? "无" : op + "（已 " + seconds(now - inflightSince) + "）");
    b.append("\n页面报错：").append(errorsText());
    try {
      PackageInfo app = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
      b.append("\nApp：").append(app.versionName);
    } catch (Exception ignored) {
      // 读不到版本不影响其他信息
    }
    b.append("\n手机：").append(Build.MANUFACTURER).append(' ').append(Build.MODEL).append("，安卓 API ").append(Build.VERSION.SDK_INT).append("，").append(Build.DISPLAY);
    if (Build.VERSION.SDK_INT >= 26) {
      PackageInfo wv = WebView.getCurrentWebViewPackage();
      b.append("\n浏览器内核：").append(wv == null ? "未知" : wv.packageName + " " + wv.versionName);
    }
    try {
      if (web != null) b.append("\nUA：").append(web.getSettings().getUserAgentString());
    } catch (Exception ignored) {
      // WebView 已销毁
    }
    return b.toString();
  }

  private static SharedPreferences prefs(Context context) {
    return context.getSharedPreferences("diag", Context.MODE_PRIVATE);
  }

  /** 上次运行时主线程卡住留下的记录（读后清除）。 */
  static String takeLastHang(Context context) {
    SharedPreferences p = prefs(context);
    String text = p.getString("hang", null);
    if (text != null) p.edit().remove("hang").apply();
    return text;
  }

  private static volatile boolean watching = false;

  /** 后台线程看守主线程：主线程超过 5 秒没响应就记下它的调用栈。 */
  static void watchMainThread(Context context) {
    if (watching) return;
    watching = true;
    Context app = context.getApplicationContext();
    Handler main = new Handler(Looper.getMainLooper());
    Thread t = new Thread(() -> {
      boolean recorded = false;
      while (true) {
        final long[] ran = { 0 };
        main.post(() -> ran[0] = SystemClock.elapsedRealtime());
        long posted = SystemClock.elapsedRealtime();
        try {
          Thread.sleep(5000);
        } catch (InterruptedException e) {
          return;
        }
        if (ran[0] == 0 && !recorded) {
          StringBuilder b = new StringBuilder();
          b.append("主线程卡住超过 ").append(seconds(SystemClock.elapsedRealtime() - posted));
          b.append("（启动后 ").append(seconds(posted - STARTED)).append("）");
          b.append("\n页面进度：").append(stage);
          String op = inflightOp;
          b.append("\n进行中的原生调用：").append(op == null ? "无" : op);
          b.append("\n主线程调用栈：");
          StackTraceElement[] stack = Looper.getMainLooper().getThread().getStackTrace();
          for (int i = 0; i < Math.min(stack.length, 25); i++) b.append("\n  at ").append(stack[i]);
          b.append("\n手机：").append(Build.MANUFACTURER).append(' ').append(Build.MODEL).append("，安卓 API ").append(Build.VERSION.SDK_INT).append("，").append(Build.DISPLAY);
          prefs(app).edit().putString("hang", b.toString()).commit();
          recorded = true;
        } else if (ran[0] != 0) {
          recorded = false;
        }
      }
    }, "smartrouter-watchdog");
    t.setDaemon(true);
    t.start();
  }
}
