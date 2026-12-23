package io.github.smartrouter.mobile;

import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.PowerManager;
import android.provider.Settings;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import java.io.IOException;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import okhttp3.Call;
import okhttp3.Callback;
import okhttp3.MediaType;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * 给网页层（window.SRNative）用的原生能力。只对本应用自带的页面开放（MainActivity 只加载打包进 assets 的页面）。
 * 网络请求一律经 PinnedClient，只信任 Let's Encrypt 的根证书，并核对网关 IP。
 */
final class NativeBridge {
  private final Context context;
  private final WebView web;
  private final SecureStore store;
  private final Handler main = new Handler(Looper.getMainLooper());
  private final Map<String, WebSocket> sockets = new ConcurrentHashMap<>();

  NativeBridge(Context context, WebView web) {
    this.context = context;
    this.web = web;
    this.store = new SecureStore(context);
  }

  private void js(String script) {
    main.post(() -> web.evaluateJavascript(script, null));
  }

  private void resolve(String id, boolean ok, String payload) {
    js("window.__srNative&&window.__srNative.resolve(" + JSONObject.quote(id) + "," + ok + "," + JSONObject.quote(payload) + ")");
  }

  private void wsEvent(String id, String type, String data) {
    js("window.__srNative&&window.__srNative.ws(" + JSONObject.quote(id) + "," + JSONObject.quote(type) + "," + JSONObject.quote(data) + ")");
  }

  private static String reply(boolean ok, Object value, String error) {
    try {
      JSONObject o = new JSONObject().put("ok", ok);
      if (ok) o.put("value", value == null ? JSONObject.NULL : value);
      else o.put("error", error);
      return o.toString();
    } catch (Exception e) {
      return "{\"ok\":false,\"error\":\"内部错误\"}";
    }
  }

  /** 卡死诊断：页面每秒报到一次，带上启动走到哪一步（见 Diag）。 */
  @JavascriptInterface
  public void beat(String stage) {
    Diag.beat(stage);
  }

  /** 卡死诊断：页面脚本报错。 */
  @JavascriptInterface
  public void report(String message) {
    Diag.error(message);
  }

  /** 同步的小操作：安全存储、剪贴板。 */
  @JavascriptInterface
  public String call(String json) {
    try {
      JSONObject a = new JSONObject(json);
      String op = a.getString("op");
      Diag.inflightOp = op;
      Diag.inflightSince = android.os.SystemClock.elapsedRealtime();
      switch (op) {
        case "secureGet":
          return reply(true, store.get(a.getString("name")), null);
        case "secureSet":
          store.put(a.getString("name"), a.getString("value"));
          return reply(true, null, null);
        case "secureRemove":
          store.remove(a.getString("name"));
          return reply(true, null, null);
        case "copy": {
          ClipboardManager cm = (ClipboardManager) context.getSystemService(Context.CLIPBOARD_SERVICE);
          String text = a.optString("text", "");
          String html = a.optString("html", "");
          cm.setPrimaryClip(html.isEmpty() ? ClipData.newPlainText("SmartRouter", text) : ClipData.newHtmlText("SmartRouter", text, html));
          return reply(true, null, null);
        }
        // 后台运行：是否已不受电池优化限制；请用户允许（系统弹窗）；打开本应用的系统设置（国产系统的"自启动""耗电"在这里）
        case "bgAllowed": {
          PowerManager pm = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
          return reply(true, pm == null || pm.isIgnoringBatteryOptimizations(context.getPackageName()), null);
        }
        case "bgRequest": {
          Intent ask = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + context.getPackageName()));
          try {
            context.startActivity(ask);
          } catch (Exception e) {
            context.startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
          }
          return reply(true, null, null);
        }
        case "bgSettings":
          context.startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + context.getPackageName())));
          return reply(true, null, null);
        default:
          return reply(false, null, "未知操作 " + op);
      }
    } catch (Exception e) {
      return reply(false, null, e.getMessage() == null ? e.toString() : e.getMessage());
    } finally {
      Diag.inflightOp = null;
    }
  }

  private final StringBuilder promptText = new StringBuilder();

  /**
   * 备用通道：部分鸿蒙手机的浏览器内核有时没把 SRNative 的方法挂上，页面改用 window.prompt 传过来（见 native.ts 的 viaPrompt）。
   * mode 是 "srnative:first|next:last|more"，内容分段到齐后执行。只在主线程调用。
   */
  String prompt(String text, String mode) {
    if (mode.startsWith("srnative:first:")) promptText.setLength(0);
    promptText.append(text);
    if (!mode.endsWith(":last")) return "";
    String json = promptText.toString();
    promptText.setLength(0);
    promptText.trimToSize();
    try {
      JSONObject o = new JSONObject(json);
      JSONArray a = o.getJSONArray("args");
      switch (o.getString("method")) {
        case "call":
          return call(a.getString(0));
        case "request":
          request(a.getString(0), a.getString(1));
          return "";
        case "wsOpen":
          wsOpen(a.getString(0), a.getString(1));
          return "";
        case "wsSend":
          wsSend(a.getString(0), a.getString(1));
          return "";
        case "wsClose":
          wsClose(a.getString(0), a.getInt(1), a.getString(2));
          return "";
        case "beat":
          beat(a.getString(0));
          return "";
        case "report":
          report(a.getString(0));
          return "";
        default:
          return null;
      }
    } catch (Exception e) {
      Diag.error("备用通道出错：" + e);
      return null;
    }
  }

  private static Request.Builder authed(JSONObject a, String path) throws Exception {
    String origin = a.getString("origin");
    if (!origin.startsWith("https://")) throw new IllegalArgumentException("网关地址必须是 https");
    return new Request.Builder()
        .url(origin + path)
        .header("Authorization", "Bearer " + a.getString("secret"))
        // 告诉网关这是手机：不强制绑定文件夹、不附本机远程控制说明
        .header("x-smartrouter-client", "mobile");
  }

  /** HTTPS 请求；结果 {status, body} 经 window.__srNative.resolve 返回。 */
  @JavascriptInterface
  public void request(String id, String json) {
    try {
      JSONObject a = new JSONObject(json);
      String method = a.getString("method");
      RequestBody body = null;
      if (a.has("bodyBase64")) {
        body = RequestBody.create(Base64.decode(a.getString("bodyBase64"), Base64.NO_WRAP), MediaType.get(a.optString("contentType", "application/octet-stream")));
      } else if (a.has("body")) {
        body = RequestBody.create(a.getString("body"), MediaType.get("application/json; charset=utf-8"));
      } else if (!method.equals("GET") && !method.equals("DELETE")) {
        body = RequestBody.create(new byte[0], null);
      }
      Request req = authed(a, a.getString("path")).method(method, body).build();
      Call call = PinnedClient.http().newCall(req);
      call.timeout().timeout(a.optLong("timeoutMs", 20000), TimeUnit.MILLISECONDS);
      call.enqueue(new Callback() {
        @Override public void onFailure(Call c, IOException e) {
          resolve(id, false, describe(e));
        }
        @Override public void onResponse(Call c, Response r) {
          try (Response res = r) {
            String text = res.body() == null ? "" : res.body().string();
            resolve(id, true, new JSONObject().put("status", res.code()).put("body", text).toString());
          } catch (Exception e) {
            resolve(id, false, describe(e));
          }
        }
      });
    } catch (Exception e) {
      resolve(id, false, describe(e));
    }
  }

  @JavascriptInterface
  public void wsOpen(String id, String json) {
    try {
      JSONObject a = new JSONObject(json);
      String origin = a.getString("origin");
      Request req = authed(a, a.getString("path")).url(origin.replaceFirst("^https", "wss") + a.getString("path")).build();
      WebSocket ws = PinnedClient.socket().newWebSocket(req, new WebSocketListener() {
        @Override public void onOpen(WebSocket s, Response r) {
          wsEvent(id, "open", "");
        }
        @Override public void onMessage(WebSocket s, String text) {
          wsEvent(id, "message", text);
        }
        @Override public void onClosing(WebSocket s, int code, String reason) {
          s.close(code == 1005 ? 1000 : code, null);
        }
        @Override public void onClosed(WebSocket s, int code, String reason) {
          sockets.remove(id);
          wsEvent(id, "closed", code + "|" + (reason == null ? "" : reason));
        }
        @Override public void onFailure(WebSocket s, Throwable t, Response r) {
          sockets.remove(id);
          wsEvent(id, "failure", r != null ? "HTTP " + r.code() : describe(t));
        }
      });
      sockets.put(id, ws);
    } catch (Exception e) {
      wsEvent(id, "failure", describe(e));
    }
  }

  @JavascriptInterface
  public void wsSend(String id, String text) {
    WebSocket ws = sockets.get(id);
    if (ws != null) ws.send(text);
  }

  @JavascriptInterface
  public void wsClose(String id, int code, String reason) {
    WebSocket ws = sockets.remove(id);
    if (ws == null) return;
    // 主动关闭或判定连接已死：直接断开，不等对方回应
    if (code == 1000) ws.close(1000, reason);
    else ws.cancel();
  }

  private static String describe(Throwable e) {
    String m = e.getMessage();
    if (e instanceof javax.net.ssl.SSLHandshakeException || (m != null && m.contains("网关证书"))) return "网关证书与 Key 不符，可能连到了错误的服务器";
    if (e instanceof java.net.SocketTimeoutException || e instanceof java.io.InterruptedIOException) return "网络超时";
    if (e instanceof java.net.UnknownHostException) return "无法解析网关地址";
    if (e instanceof java.net.ConnectException) return "无法连接网关";
    return m == null ? e.toString() : m;
  }
}
