package io.github.smartrouter.mobile;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

/**
 * 后台保持连接：App 在前台时启动的前台服务，让系统在 App 切到后台后不冻结、不回收它的进程，
 * 与网关的连接（NativeBridge 里的 WebSocket）因此一直保持，回到前台不用重连，期间的输出也不会错过。
 *
 * 安卓规定前台服务必须挂一条通知：用最低重要级别的渠道，不响铃、不振动、不在状态栏显示图标；
 * 本应用不申请通知权限，安卓 13 起这条通知默认不出现在通知栏（服务照常运行）。
 * 用户在最近任务里划掉 App 时一起停止。
 */
public class KeepAliveService extends Service {
  private static final String CHANNEL = "keepalive";
  private static final int ID = 1;

  /** 在 App 处于前台时调用（安卓 12 起不允许从后台启动前台服务）。 */
  static void start(Context context) {
    try {
      Intent intent = new Intent(context, KeepAliveService.class);
      if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent);
      else context.startService(intent);
    } catch (RuntimeException ignored) {
      // 系统不允许（极少见）：退回到原来的行为，切回前台时重连
    }
  }

  @Override
  public int onStartCommand(Intent intent, int flags, int startId) {
    NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
    if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel(CHANNEL) == null) {
      NotificationChannel channel = new NotificationChannel(CHANNEL, "后台连接", NotificationManager.IMPORTANCE_MIN);
      channel.setDescription("切到后台时保持与服务器的连接");
      channel.setShowBadge(false);
      nm.createNotificationChannel(channel);
    }
    PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, CHANNEL) : new Notification.Builder(this);
    Notification n = b.setSmallIcon(R.drawable.ic_stat_link)
        .setContentTitle("SmartRouter 保持连接中")
        .setContentText("切到后台也不会断开与服务器的连接")
        .setContentIntent(open)
        .setOngoing(true)
        .setShowWhen(false)
        .build();
    try {
      if (Build.VERSION.SDK_INT >= 34) startForeground(ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
      else startForeground(ID, n);
    } catch (RuntimeException e) {
      stopSelf();
    }
    return START_NOT_STICKY;
  }

  /** 在最近任务里划掉 App：服务一起停，App 完全退出。 */
  @Override
  public void onTaskRemoved(Intent rootIntent) {
    stopForeground(STOP_FOREGROUND_REMOVE);
    stopSelf();
  }

  @Override
  public IBinder onBind(Intent intent) {
    return null;
  }
}
