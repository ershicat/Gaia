package com.gaia.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.util.Log;

/**
 * 后台输出保活：只在「生成回复」期间活着。
 *
 * 为什么需要它：安卓会把切到后台的 WebView 进程当缓存进程冻结，黑屏后 CPU 还会休眠，
 * 流式响应就断在半路（用户看到的现象是「必须盯着，切 app 就停」）。
 * 这里做两件事：前台服务把进程提到前台服务优先级（不被冻结/回收），partial 唤醒锁让 CPU 不休眠。
 * 界面与请求都在 web 里，这里不画任何 UI，只给一条低优先级通知并负责收尾。
 */
public class KeepAliveService extends Service {

    private static final String TAG = "Gaia";
    private static final String CHANNEL_ID = "gaia-generating";
    private static final int NOTIFICATION_ID = 1001;
    /** 网页没发结束信号时的兜底上限，避免一条卡住的通知一直挂着 */
    private static final long MAX_MS = 20 * 60 * 1000L;

    static final String ACTION_START = "com.gaia.app.KEEPALIVE_START";
    static final String ACTION_STOP = "com.gaia.app.KEEPALIVE_STOP";

    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Runnable expire = new Runnable() {
        @Override
        public void run() {
            Log.i(TAG, "keepalive timeout, stop");
            stopSelf();
        }
    };
    private PowerManager.WakeLock lock;
    /** 生成期间别让 Wi-Fi 进省电/被系统切走，否则后台那条流会被网络层掐断 */
    private android.net.wifi.WifiManager.WifiLock wifiLock;

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            stopSelf();
            return START_NOT_STICKY;
        }
        try {
            startForegroundCompat(buildNotification());
        } catch (Exception e) {
            // 起不来就退化成纯唤醒锁，至少保证黑屏时网络不断
            Log.w(TAG, "startForeground failed", e);
        }
        acquireLock();
        acquireWifiLock();
        handler.removeCallbacks(expire);
        handler.postDelayed(expire, MAX_MS);
        // 被系统回收后不要自己复活：生成状态只存在于网页里，复活了也没有意义
        return START_NOT_STICKY;
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        stopSelf();
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        handler.removeCallbacks(expire);
        releaseWifiLock();
        releaseLock();
        super.onDestroy();
    }

    private Notification buildNotification() {
        NotificationManager manager = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26 && manager != null) {
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID, "生成中", NotificationManager.IMPORTANCE_LOW);
            channel.setDescription("模型生成回复时保持后台运行");
            channel.setShowBadge(false);
            channel.setSound(null, null);
            manager.createNotificationChannel(channel);
        }
        Intent open = new Intent(this, MainActivity.class);
        open.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_NEW_TASK);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent content = PendingIntent.getActivity(this, 0, open, flags);
        Notification.Builder builder = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);
        builder.setSmallIcon(R.drawable.ic_stat_gaia)
                .setContentTitle("Gaia 正在生成回复")
                .setContentText("可以切到别的应用或锁屏，生成完会自动保存")
                .setContentIntent(content)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setShowWhen(false)
                .setCategory(Notification.CATEGORY_SERVICE);
        return builder.build();
    }

    private void startForegroundCompat(Notification notification) {
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
    }

    private void acquireLock() {
        if (lock != null) {
            return;
        }
        try {
            PowerManager power = (PowerManager) getSystemService(POWER_SERVICE);
            if (power == null) {
                return;
            }
            lock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Gaia:generating");
            lock.setReferenceCounted(false);
            lock.acquire(MAX_MS);
            Log.i(TAG, "keepalive wake lock acquired");
        } catch (Exception e) {
            Log.w(TAG, "wake lock failed", e);
            lock = null;
        }
    }

    private void releaseLock() {
        if (lock == null) {
            return;
        }
        try {
            if (lock.isHeld()) {
                lock.release();
            }
        } catch (Exception e) {
            Log.w(TAG, "wake lock release failed", e);
        }
        lock = null;
        Log.i(TAG, "keepalive wake lock released");
    }

    /**
     * Wi-Fi 常亮：切到后台 / 熄屏时系统会让 Wi-Fi 进省电甚至切到蜂窝，
     * 那条已经建立的长连接会被网络层直接 abort（实测 SocketException: Software caused connection abort）。
     */
    private void acquireWifiLock() {
        if (wifiLock != null) {
            return;
        }
        try {
            android.net.wifi.WifiManager wifi =
                    (android.net.wifi.WifiManager) getApplicationContext()
                            .getSystemService(WIFI_SERVICE);
            if (wifi == null) {
                return;
            }
            int mode = Build.VERSION.SDK_INT >= 12
                    ? android.net.wifi.WifiManager.WIFI_MODE_FULL_HIGH_PERF
                    : android.net.wifi.WifiManager.WIFI_MODE_FULL;
            wifiLock = wifi.createWifiLock(mode, "Gaia:generating");
            wifiLock.setReferenceCounted(false);
            wifiLock.acquire();
            Log.i(TAG, "keepalive wifi lock acquired");
        } catch (Exception e) {
            Log.w(TAG, "wifi lock failed", e);
            wifiLock = null;
        }
    }

    private void releaseWifiLock() {
        if (wifiLock == null) {
            return;
        }
        try {
            if (wifiLock.isHeld()) {
                wifiLock.release();
            }
        } catch (Exception e) {
            Log.w(TAG, "wifi lock release failed", e);
        }
        wifiLock = null;
        Log.i(TAG, "keepalive wifi lock released");
    }
}
