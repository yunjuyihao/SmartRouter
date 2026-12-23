package io.github.smartrouter.mobile;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.SocketAddress;
import java.net.SocketException;
import java.net.SocketTimeoutException;
import java.util.ArrayList;
import java.util.List;
import javax.net.SocketFactory;
import javax.net.ssl.SSLSocketFactory;

/**
 * 线路丢包时，新建连接的第一个包丢了，系统要等 1 秒以上才重发，连丢几次就是好几秒。
 * 所以一条连接迟迟没建好，就按 STARTS 的时刻（毫秒）再各开一条，谁先连上用谁，其余立即关掉
 * （与电脑客户端的 race.ts 同样的做法）。线路正常时第一条在第二条开始之前就连上了，不会多开。
 *
 * 只抢 TCP 连接这一步：TLS 握手、证书与 IP 核对、HTTP / WebSocket 请求仍由 OkHttp 在胜出的那一条上做一次，
 * 所以网关不会看到重复的请求。
 */
final class RacingSocketFactory extends SocketFactory {
  private static final int[] STARTS = { 0, 600, 1500, 3000, 6000 };

  @Override public Socket createSocket() {
    return new RacingSocket();
  }

  // OkHttp 只用上面那个；其余按普通方式连接
  @Override public Socket createSocket(String host, int port) throws IOException {
    return new Socket(host, port);
  }
  @Override public Socket createSocket(String host, int port, InetAddress local, int localPort) throws IOException {
    return new Socket(host, port, local, localPort);
  }
  @Override public Socket createSocket(InetAddress host, int port) throws IOException {
    return new Socket(host, port);
  }
  @Override public Socket createSocket(InetAddress host, int port, InetAddress local, int localPort) throws IOException {
    return new Socket(host, port, local, localPort);
  }

  /** 在胜出的真实连接上建立 TLS：系统的 TLS 实现要直接用真实连接的文件描述符，不能把外壳交给它。 */
  static SSLSocketFactory unwrapping(SSLSocketFactory tls) {
    return new SSLSocketFactory() {
      @Override public Socket createSocket(Socket s, String host, int port, boolean autoClose) throws IOException {
        return tls.createSocket(s instanceof RacingSocket ? ((RacingSocket) s).connected() : s, host, port, autoClose);
      }
      @Override public String[] getDefaultCipherSuites() {
        return tls.getDefaultCipherSuites();
      }
      @Override public String[] getSupportedCipherSuites() {
        return tls.getSupportedCipherSuites();
      }
      @Override public Socket createSocket() throws IOException {
        return tls.createSocket();
      }
      @Override public Socket createSocket(String host, int port) throws IOException {
        return tls.createSocket(host, port);
      }
      @Override public Socket createSocket(String host, int port, InetAddress local, int localPort) throws IOException {
        return tls.createSocket(host, port, local, localPort);
      }
      @Override public Socket createSocket(InetAddress host, int port) throws IOException {
        return tls.createSocket(host, port);
      }
      @Override public Socket createSocket(InetAddress host, int port, InetAddress local, int localPort) throws IOException {
        return tls.createSocket(host, port, local, localPort);
      }
    };
  }

  /** 交给 OkHttp 的外壳：connect 时抢连，之后的操作都转给胜出的真实连接。 */
  private static final class RacingSocket extends Socket {
    private final Object lock = new Object();
    /** 正在连接的（受 lock 保护） */
    private final List<Socket> trying = new ArrayList<>();
    private volatile Socket winner;
    private volatile boolean closed;
    private IOException lastError;
    private int soTimeout;

    @Override public void connect(SocketAddress endpoint) throws IOException {
      connect(endpoint, 0);
    }

    @Override public void connect(SocketAddress endpoint, int timeout) throws IOException {
      final long begin = System.nanoTime();
      synchronized (lock) {
        if (closed) throw new SocketException("Socket closed");
        if (winner != null) throw new SocketException("already connected");
        int next = 0;
        try {
          while (winner == null) {
            if (closed) throw new SocketException("Socket closed");
            // 开过的都失败了（拒绝连接、断网）：立即报错，由外层决定何时重试
            if (next > 0 && trying.isEmpty()) throw lastError != null ? lastError : new SocketException("connect failed");
            long elapsed = (System.nanoTime() - begin) / 1_000_000;
            if (timeout > 0 && elapsed >= timeout) throw new SocketTimeoutException("failed to connect to " + endpoint + " after " + timeout + "ms");
            if (next < STARTS.length && elapsed >= STARTS[next]) {
              next++;
              attempt(endpoint, timeout > 0 ? (int) Math.max(1, timeout - elapsed) : 0);
              continue;
            }
            long wait = next < STARTS.length ? STARTS[next] - elapsed : Long.MAX_VALUE;
            if (timeout > 0) wait = Math.min(wait, timeout - elapsed);
            lock.wait(wait == Long.MAX_VALUE ? 0 : Math.max(1, wait));
          }
          winner.setSoTimeout(soTimeout);
        } catch (InterruptedException e) {
          Thread.currentThread().interrupt();
          throw new java.io.InterruptedIOException("interrupted");
        } finally {
          for (Socket s : trying) quietly(s);
          trying.clear();
        }
      }
    }

    /** 持有 lock 时调用。 */
    private void attempt(SocketAddress endpoint, int timeout) {
      final Socket s = new Socket();
      trying.add(s);
      Thread t = new Thread(() -> {
        IOException error = null;
        try {
          s.connect(endpoint, timeout);
        } catch (IOException e) {
          error = e;
        } catch (RuntimeException e) {
          error = new IOException(e);
        }
        synchronized (lock) {
          // 已经不在名单里：别的先连上了，或整个连接已取消
          if (!trying.remove(s)) quietly(s);
          else if (error != null) {
            lastError = error;
            quietly(s);
          } else if (winner == null) winner = s;
          else quietly(s);
          lock.notifyAll();
        }
      }, "sr-connect");
      t.setDaemon(true);
      t.start();
    }

    private static void quietly(Socket s) {
      try {
        s.close();
      } catch (IOException ignored) {
        // 关闭落选的连接，出错无所谓
      }
    }

    Socket connected() throws SocketException {
      Socket s = winner;
      if (s == null) throw new SocketException("Socket is not connected");
      return s;
    }

    /** 可能由别的线程调用（取消请求）：让正在等的 connect 立即返回。 */
    @Override public void close() throws IOException {
      synchronized (lock) {
        closed = true;
        for (Socket s : trying) quietly(s);
        trying.clear();
        lock.notifyAll();
      }
      if (winner != null) winner.close();
    }

    @Override public boolean isClosed() {
      return closed || (winner != null && winner.isClosed());
    }
    @Override public boolean isConnected() {
      return winner != null;
    }
    @Override public void setSoTimeout(int ms) throws SocketException {
      soTimeout = ms;
      if (winner != null) winner.setSoTimeout(ms);
    }
    @Override public int getSoTimeout() throws SocketException {
      return winner != null ? winner.getSoTimeout() : soTimeout;
    }
    @Override public InputStream getInputStream() throws IOException {
      return connected().getInputStream();
    }
    @Override public OutputStream getOutputStream() throws IOException {
      return connected().getOutputStream();
    }
    @Override public boolean isInputShutdown() {
      return winner != null && winner.isInputShutdown();
    }
    @Override public boolean isOutputShutdown() {
      return winner != null && winner.isOutputShutdown();
    }
    @Override public void shutdownInput() throws IOException {
      connected().shutdownInput();
    }
    @Override public void shutdownOutput() throws IOException {
      connected().shutdownOutput();
    }
    @Override public void setTcpNoDelay(boolean on) throws SocketException {
      connected().setTcpNoDelay(on);
    }
    @Override public boolean getTcpNoDelay() throws SocketException {
      return connected().getTcpNoDelay();
    }
    @Override public InetAddress getInetAddress() {
      return winner == null ? null : winner.getInetAddress();
    }
    @Override public int getPort() {
      return winner == null ? 0 : winner.getPort();
    }
    @Override public int getLocalPort() {
      return winner == null ? -1 : winner.getLocalPort();
    }
    @Override public SocketAddress getRemoteSocketAddress() {
      return winner == null ? null : winner.getRemoteSocketAddress();
    }
    @Override public String toString() {
      return "RacingSocket[" + winner + "]";
    }
  }
}
