package io.github.smartrouter.mobile;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipboardManager;
import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.KeyEvent;
import android.webkit.JsPromptResult;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebViewRenderProcess;
import android.webkit.WebViewRenderProcessClient;
import android.widget.Toast;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.provider.MediaStore;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.view.Window;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import java.io.IOException;
import java.io.InputStream;
import java.util.HashMap;
import java.util.Map;

/**
 * 整个界面是一个 WebView，加载打包在 assets/web 里的页面（与电脑客户端同一套界面代码）。
 * 页面用一个只在本机存在的 https 地址提供，这样它是"安全上下文"（可以用 crypto.subtle 等），
 * 也不需要放开 file:// 访问。除此之外的链接一律交给系统浏览器打开。
 */
public class MainActivity extends Activity {
  private static final String HOST = "app.smartrouter.local";
  private static final String ENTRY = "https://" + HOST + "/index.html";
  private static final int PICK_FILES = 1;
  private static final int TAKE_PHOTO = 2;
  private static final Map<String, String> TYPES = new HashMap<>();
  static {
    TYPES.put("html", "text/html");
    TYPES.put("js", "text/javascript");
    TYPES.put("css", "text/css");
    TYPES.put("json", "application/json");
    TYPES.put("svg", "image/svg+xml");
    TYPES.put("png", "image/png");
    TYPES.put("woff", "font/woff");
    TYPES.put("woff2", "font/woff2");
    TYPES.put("ttf", "font/ttf");
  }

  private WebView web;
  private ValueCallback<Uri[]> fileCallback;
  /** 正在拍的照片（相机写入这里） */
  private Uri photoUri;
  /** 卡死诊断（见 Diag）：本次运行是否已自动弹过；回到前台的时间（在后台时为 0）；连按音量减键计数 */
  private boolean diagShown;
  private long resumedAt;
  private long pageStartedAt;
  private int volumePresses;
  private long volumeFirstAt;
  private final Handler ui = new Handler(Looper.getMainLooper());

  @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
  @Override
  protected void onCreate(Bundle state) {
    super.onCreate(state);
    Diag.watchMainThread(this);
    PinnedClient.init(this);
    // 后台保持连接：App 在前台时启动（切到后台后进程不被冻结，连接不断）
    KeepAliveService.start(this);
    Window w = getWindow();
    w.setStatusBarColor(Color.parseColor("#f3f1ea"));
    w.setNavigationBarColor(Color.parseColor("#faf9f5"));

    web = new WebView(this);
    web.setBackgroundColor(Color.parseColor("#faf9f5"));
    WebSettings s = web.getSettings();
    s.setJavaScriptEnabled(true);
    s.setDomStorageEnabled(true);
    s.setAllowFileAccess(false);
    s.setAllowContentAccess(false);
    s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
    s.setTextZoom(100);
    NativeBridge bridge = new NativeBridge(this, web);
    web.addJavascriptInterface(bridge, "SRNative");

    web.setWebViewClient(new WebViewClient() {
      @Override
      public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest req) {
        Uri url = req.getUrl();
        if (!HOST.equals(url.getHost())) return null;
        String path = url.getPath() == null || url.getPath().equals("/") ? "/index.html" : url.getPath();
        if (path.contains("..")) return null;
        try {
          InputStream in = getAssets().open("web" + path);
          String ext = path.substring(path.lastIndexOf('.') + 1).toLowerCase();
          String type = TYPES.containsKey(ext) ? TYPES.get(ext) : "application/octet-stream";
          WebResourceResponse res = new WebResourceResponse(type, "utf-8", in);
          Map<String, String> headers = new HashMap<>();
          headers.put("Cache-Control", "no-cache");
          res.setResponseHeaders(headers);
          return res;
        } catch (IOException e) {
          return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", new HashMap<>(), null);
        }
      }

      // 网页渲染进程崩溃或被系统回收：不让整个 App 跟着退出，记下原因并提示
      @Override
      public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
        Diag.error("网页渲染进程退出（" + (detail.didCrash() ? "崩溃" : "被系统回收") + "）");
        showDiag("网页渲染进程退出，请关闭 App 后重新打开", false);
        return true;
      }

      @Override
      public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
        Uri url = req.getUrl();
        if (HOST.equals(url.getHost())) return false;
        String scheme = url.getScheme();
        if ("http".equals(scheme) || "https".equals(scheme) || "mailto".equals(scheme)) {
          try {
            startActivity(new Intent(Intent.ACTION_VIEW, url));
          } catch (ActivityNotFoundException ignored) {
            // 没有能打开它的应用
          }
        }
        return true;
      }
    });

    web.setWebChromeClient(new WebChromeClient() {
      // 原生接口的备用通道（见 NativeBridge.prompt）：只认本应用自己的页面，不弹窗
      @Override
      public boolean onJsPrompt(WebView view, String url, String message, String mode, JsPromptResult result) {
        if (mode == null || !mode.startsWith("srnative:") || url == null || !HOST.equals(Uri.parse(url).getHost())) return super.onJsPrompt(view, url, message, mode, result);
        String reply = bridge.prompt(message, mode);
        if (reply == null) result.cancel();
        else result.confirm(reply);
        return true;
      }

      // 页面里点"添加附件"（<input type=file>）：交给系统文件选择器
      @Override
      public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
        if (fileCallback != null) fileCallback.onReceiveValue(null);
        fileCallback = callback;
        // 页面要求拍照（<input capture>）：打开系统相机，照片写进本应用的缓存目录
        if (params.isCaptureEnabled()) {
          if (takePhoto()) return true;
          fileCallback = null;
          return false;
        }
        boolean multiple = params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE;
        // 页面要图片（"图片"按钮）：直接打开相册
        if (wantsImages(params)) {
          if (pickImages(multiple)) return true;
          fileCallback = null;
          return false;
        }
        Intent intent = new Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*");
        intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple);
        try {
          startActivityForResult(Intent.createChooser(intent, "选择要发送的文件"), PICK_FILES);
        } catch (ActivityNotFoundException e) {
          fileCallback = null;
          return false;
        }
        return true;
      }

      // 新窗口（target=_blank 的链接）：交给系统浏览器
      @Override
      public boolean onCreateWindow(WebView view, boolean dialog, boolean userGesture, android.os.Message resultMsg) {
        WebView.HitTestResult hit = view.getHitTestResult();
        String url = hit == null ? null : hit.getExtra();
        if (url != null && (url.startsWith("http://") || url.startsWith("https://"))) {
          try {
            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
          } catch (ActivityNotFoundException ignored) {
            // 没有浏览器
          }
        }
        return false;
      }
    });
    s.setSupportMultipleWindows(true);

    // 网页渲染进程卡住（安卓 10 起系统会通知）
    if (android.os.Build.VERSION.SDK_INT >= 29) {
      web.setWebViewRenderProcessClient(new WebViewRenderProcessClient() {
        @Override
        public void onRenderProcessUnresponsive(WebView view, WebViewRenderProcess renderer) {
          showDiag("网页渲染进程无响应（页面脚本或绘制卡住）", true);
        }

        @Override
        public void onRenderProcessResponsive(WebView view, WebViewRenderProcess renderer) {
          // 恢复了：不处理
        }
      });
    }

    setContentView(web);
    pageStartedAt = SystemClock.elapsedRealtime();
    if (state != null) web.restoreState(state);
    else web.loadUrl(ENTRY);
    // 上次运行时主线程卡住：显示当时记下的情况
    String hang = Diag.takeLastHang(this);
    if (hang != null) showText("上次运行时界面卡住", hang);
    ui.postDelayed(this::checkStall, 2000);
  }

  /** 每 2 秒检查一次：App 在前台 8 秒以上而页面不再报到（或一直没报到），自动弹出诊断信息（每次运行只自动弹一次）。 */
  private void checkStall() {
    if (isFinishing()) return;
    long now = SystemClock.elapsedRealtime();
    if (!diagShown && resumedAt != 0 && now - resumedAt >= 8000) {
      if (Diag.lastBeat == 0 && now - pageStartedAt >= 15000) showDiag("页面脚本一直没有运行起来", true);
      else if (Diag.lastBeat != 0 && now - Diag.lastBeat >= 8000) showDiag("页面脚本停止响应", true);
    }
    ui.postDelayed(this::checkStall, 2000);
  }

  private void showDiag(String reason, boolean auto) {
    if (auto) {
      if (diagShown) return;
      diagShown = true;
    }
    showText("SmartRouter 诊断信息", Diag.report(this, web, reason));
  }

  private void showText(String title, String text) {
    if (isFinishing()) return;
    new AlertDialog.Builder(this)
        .setTitle(title)
        .setMessage(text + "\n\n请截图，或点“复制”后发给管理员。")
        .setPositiveButton("复制", (d, w) -> {
          ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
          cm.setPrimaryClip(ClipData.newPlainText("SmartRouter 诊断信息", title + "\n" + text));
          Toast.makeText(this, "已复制诊断信息", Toast.LENGTH_SHORT).show();
        })
        .setNeutralButton("重新加载页面", (d, w) -> {
          if (web != null) web.loadUrl(ENTRY);
        })
        .setNegativeButton("关闭", null)
        .show();
  }

  /** 连按三次音量减键（2 秒内）：手动查看诊断信息。页面卡住时原生层照样能收到按键。 */
  @Override
  public boolean dispatchKeyEvent(KeyEvent event) {
    if (event.getKeyCode() == KeyEvent.KEYCODE_VOLUME_DOWN && event.getAction() == KeyEvent.ACTION_DOWN && event.getRepeatCount() == 0) {
      long now = SystemClock.elapsedRealtime();
      if (now - volumeFirstAt > 2000) {
        volumeFirstAt = now;
        volumePresses = 0;
      }
      if (++volumePresses >= 3) {
        volumePresses = 0;
        volumeFirstAt = 0;
        showDiag("手动查看（连按音量减键）", false);
        return true;
      }
    }
    return super.dispatchKeyEvent(event);
  }

  @Override
  protected void onResume() {
    super.onResume();
    resumedAt = SystemClock.elapsedRealtime();
  }

  @Override
  protected void onPause() {
    resumedAt = 0;
    super.onPause();
  }

  private static boolean wantsImages(WebChromeClient.FileChooserParams params) {
    String[] types = params.getAcceptTypes();
    if (types == null || types.length == 0) return false;
    for (String t : types) if (t == null || !t.startsWith("image/")) return false;
    return true;
  }

  /**
   * 打开相册选图：优先交给手机自带的图库应用（荣耀等手机上就是"图库"），
   * 没有图库应用时用系统的照片选择器，再不行退回到只显示图片的文件选择。
   */
  private boolean pickImages(boolean multiple) {
    Intent gallery = new Intent(Intent.ACTION_PICK, MediaStore.Images.Media.EXTERNAL_CONTENT_URI).setType("image/*");
    gallery.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple);
    try {
      startActivityForResult(gallery, PICK_FILES);
      return true;
    } catch (ActivityNotFoundException ignored) {
      // 继续尝试下一种
    }
    if (android.os.Build.VERSION.SDK_INT >= 33) {
      Intent picker = new Intent(MediaStore.ACTION_PICK_IMAGES);
      if (multiple) picker.putExtra(MediaStore.EXTRA_PICK_IMAGES_MAX, Math.min(9, MediaStore.getPickImagesMaxLimit()));
      try {
        startActivityForResult(picker, PICK_FILES);
        return true;
      } catch (ActivityNotFoundException ignored) {
        // 继续尝试下一种
      }
    }
    Intent content = new Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE).setType("image/*");
    content.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple);
    try {
      startActivityForResult(content, PICK_FILES);
      return true;
    } catch (ActivityNotFoundException e) {
      return false;
    }
  }

  /** 用系统相机拍照：不需要相机权限（本应用没有声明 CAMERA，交给相机应用完成）。 */
  private boolean takePhoto() {
    try {
      // 清掉上次留下的照片
      java.io.File[] old = PhotoProvider.dir(this).listFiles();
      if (old != null) for (java.io.File f : old) f.delete();
      photoUri = PhotoProvider.uriFor("photo-" + System.currentTimeMillis() + ".jpg");
      Intent intent = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
      intent.putExtra(MediaStore.EXTRA_OUTPUT, photoUri);
      intent.setClipData(ClipData.newRawUri("photo", photoUri));
      intent.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
      startActivityForResult(intent, TAKE_PHOTO);
      return true;
    } catch (ActivityNotFoundException e) {
      photoUri = null;
      return false;
    }
  }

  @Override
  protected void onActivityResult(int requestCode, int resultCode, Intent data) {
    super.onActivityResult(requestCode, resultCode, data);
    if (requestCode == TAKE_PHOTO && fileCallback != null) {
      fileCallback.onReceiveValue(resultCode == RESULT_OK && photoUri != null ? new Uri[] { photoUri } : null);
      fileCallback = null;
      return;
    }
    if (requestCode != PICK_FILES || fileCallback == null) return;
    Uri[] result = null;
    if (resultCode == RESULT_OK && data != null) {
      if (data.getClipData() != null) {
        result = new Uri[data.getClipData().getItemCount()];
        for (int i = 0; i < result.length; i++) result[i] = data.getClipData().getItemAt(i).getUri();
      } else if (data.getData() != null) {
        result = new Uri[] { data.getData() };
      }
    }
    fileCallback.onReceiveValue(result);
    fileCallback = null;
  }

  @Override
  protected void onSaveInstanceState(Bundle out) {
    super.onSaveInstanceState(out);
    web.saveState(out);
  }

  /** 返回键：退到后台而不是关闭，回来时对话还在。 */
  @Override
  public void onBackPressed() {
    moveTaskToBack(true);
  }

  @Override
  protected void onDestroy() {
    if (web != null) web.destroy();
    super.onDestroy();
  }
}
