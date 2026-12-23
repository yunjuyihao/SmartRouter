package io.github.smartrouter.mobile;

import android.content.Context;
import java.io.InputStream;
import java.security.KeyStore;
import java.security.cert.Certificate;
import java.security.cert.CertificateFactory;
import java.util.concurrent.TimeUnit;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManager;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509TrustManager;
import okhttp3.OkHttpClient;

/**
 * 网关证书（0.18.0 起）由 Let's Encrypt 为网关 IP 签发：只信任打包在 App 里的 Let's Encrypt（ISRG）根证书
 * （res/raw/letsencrypt_roots.pem，与电脑客户端相同的四张），不用手机系统证书库里的其他机构，也不依赖系统版本是否收录了新根证书。
 * 证书链、有效期由系统的 PKIX 校验完成；OkHttp 默认的主机名校验会核对证书里的 IP 与 Key 里的地址一致。
 */
final class PinnedClient {
  private static volatile OkHttpClient http;
  private static volatile OkHttpClient socket;
  private static Context app;

  private PinnedClient() {}

  static void init(Context context) {
    app = context.getApplicationContext();
  }

  private static X509TrustManager trust() throws Exception {
    KeyStore store = KeyStore.getInstance(KeyStore.getDefaultType());
    store.load(null, null);
    CertificateFactory cf = CertificateFactory.getInstance("X.509");
    try (InputStream in = app.getResources().openRawResource(R.raw.letsencrypt_roots)) {
      int i = 0;
      for (Certificate c : cf.generateCertificates(in)) store.setCertificateEntry("isrg-" + i++, c);
    }
    TrustManagerFactory tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
    tmf.init(store);
    for (TrustManager tm : tmf.getTrustManagers()) {
      if (tm instanceof X509TrustManager) return (X509TrustManager) tm;
    }
    throw new IllegalStateException("没有可用的证书校验器");
  }

  private static OkHttpClient build(boolean longLived) {
    try {
      X509TrustManager trust = trust();
      SSLContext ctx = SSLContext.getInstance("TLS");
      ctx.init(null, new TrustManager[] { trust }, null);
      OkHttpClient.Builder b = new OkHttpClient.Builder()
          // 丢包时抢连，见 RacingSocketFactory
          .socketFactory(new RacingSocketFactory())
          .sslSocketFactory(RacingSocketFactory.unwrapping(ctx.getSocketFactory()), trust)
          .connectTimeout(15, TimeUnit.SECONDS)
          .retryOnConnectionFailure(false);
      if (longLived) {
        // 长连接：不设读超时（由界面层的心跳判断死连接），系统层每 20 秒 ping 一次
        b.readTimeout(0, TimeUnit.MILLISECONDS).pingInterval(20, TimeUnit.SECONDS);
      } else {
        b.readTimeout(60, TimeUnit.SECONDS).writeTimeout(120, TimeUnit.SECONDS);
      }
      return b.build();
    } catch (Exception e) {
      throw new IllegalStateException("无法创建安全连接：" + e.getMessage(), e);
    }
  }

  static OkHttpClient http() {
    if (http == null) {
      synchronized (PinnedClient.class) {
        if (http == null) http = build(false);
      }
    }
    return http;
  }

  static OkHttpClient socket() {
    if (socket == null) {
      synchronized (PinnedClient.class) {
        if (socket == null) socket = build(true);
      }
    }
    return socket;
  }
}
