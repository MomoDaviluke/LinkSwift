package com.linkswift.core.download

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.drawable.Icon
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.util.Log

data class DownloadNotificationState(
    val totalSpeedBps: Long = 0L,
    val activeCount: Int = 0,
    val downloadedBytes: Long = 0L,
    val totalBytes: Long = 0L
)

object DownloadServiceBridge {
    interface CommandHandler {
        fun pauseAll()
        fun resumeAll()
        fun cancelAll()
        /** Number of tasks that are still actively running/exporting. */
        fun activeTaskCount(): Int = 0
    }

    @Volatile
    var commandHandler: CommandHandler? = null
}

interface DownloadNotifier {
    fun onActive(tasks: List<com.linkswift.core.model.DownloadTask>, totalSpeedBps: Long, activeCount: Int)
    fun onIdle()
}

/**
 * Foreground dataSync service with a persistent progress notification, quick
 * pause/resume/cancel actions and reference-counted-free PartialWakeLock +
 * WifiLock held only while downloads are active.
 */
class DownloadForegroundService : Service() {
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var isForeground = false
    private var lastState: DownloadNotificationState = DownloadNotificationState()
    private val mainHandler = Handler(Looper.getMainLooper())

    override fun onCreate() {
        super.onCreate()
        ensureChannel(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action
        val state = readState(intent) ?: lastState
        lastState = state
        when (action) {
            ACTION_STOP -> {
                // stop() may arrive through startForegroundService() when a short task
                // finishes immediately; fulfill the startForeground contract first.
                ensureForeground(state)
                stopForegroundAndSelf()
                return START_NOT_STICKY
            }
            ACTION_PAUSE_ALL, ACTION_CANCEL_ALL -> {
                ensureForeground(state)
                val handler = DownloadServiceBridge.commandHandler
                if (action == ACTION_PAUSE_ALL) {
                    handler?.pauseAll()
                } else {
                    handler?.cancelAll()
                }
                // Never newly acquire locks in pause/cancel branches. Stop immediately
                // when there is no handler or no active work left.
                if (handler == null || handler.activeTaskCount() <= 0) {
                    stopForegroundAndSelf()
                }
                return START_NOT_STICKY
            }
            ACTION_RESUME_ALL -> {
                ensureForeground(state)
                val handler = DownloadServiceBridge.commandHandler
                if (handler == null) {
                    stopForegroundAndSelf()
                    return START_NOT_STICKY
                }
                handler.resumeAll()
                if (handler.activeTaskCount() > 0) {
                    acquireLocks()
                } else {
                    // resumeAll() schedules queued tasks asynchronously; re-check briefly
                    // so we neither release too early nor keep locks alive when idle.
                    mainHandler.postDelayed({
                        val current = DownloadServiceBridge.commandHandler
                        if (current == null || current.activeTaskCount() <= 0) {
                            if (isForeground) stopForegroundAndSelf()
                        }
                    }, RESUME_IDLE_CHECK_MS)
                }
                return START_NOT_STICKY
            }
            else -> {
                ensureForeground(state)
                if (state.activeCount > 0) {
                    acquireLocks()
                } else {
                    stopForegroundAndSelf()
                }
                return START_NOT_STICKY
            }
        }
    }

    /**
     * Android 15+ dataSync foreground service quota callback. Pause all tasks,
     * release WakeLock/WifiLock and stop before the system throws
     * RemoteServiceException for exceeding the time budget.
     */
    override fun onTimeout(startId: Int, fgsType: Int) {
        Log.w(TAG, "前台服务达到系统超时限制，暂停全部下载")
        DownloadServiceBridge.commandHandler?.pauseAll()
        stopForegroundAndSelf()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        mainHandler.removeCallbacksAndMessages(null)
        releaseLocks()
        if (isForeground) {
            runCatching { stopForeground(STOP_FOREGROUND_REMOVE) }
            isForeground = false
        }
        super.onDestroy()
    }

    private fun ensureForeground(state: DownloadNotificationState) {
        val notification = buildNotification(state)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
        isForeground = true
    }

    private fun stopForegroundAndSelf() {
        releaseLocks()
        if (isForeground) {
            runCatching { stopForeground(STOP_FOREGROUND_REMOVE) }
            isForeground = false
        }
        stopSelf()
    }

    @SuppressLint("WakelockTimeout")
    private fun acquireLocks() {
        try {
            if (wakeLock == null) {
                val power = getSystemService(Context.POWER_SERVICE) as? PowerManager
                wakeLock = power?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "LinkSwift:download")
                    ?.apply { setReferenceCounted(false) }
            }
            if (wakeLock?.isHeld != true) wakeLock?.acquire()
        } catch (e: Exception) {
            Log.w(TAG, "无法持有下载唤醒锁")
        }
        try {
            if (wifiLock == null) {
                val wifi = applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
                val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    WifiManager.WIFI_MODE_FULL_LOW_LATENCY
                } else {
                    @Suppress("DEPRECATION")
                    WifiManager.WIFI_MODE_FULL_HIGH_PERF
                }
                wifiLock = wifi?.createWifiLock(mode, "LinkSwift:wifi")
                    ?.apply { setReferenceCounted(false) }
            }
            if (wifiLock?.isHeld != true) wifiLock?.acquire()
        } catch (e: Exception) {
            Log.w(TAG, "无法持有 Wi-Fi 锁")
        }
    }

    private fun releaseLocks() {
        runCatching {
            if (wakeLock?.isHeld == true) wakeLock?.release()
        }
        runCatching {
            if (wifiLock?.isHeld == true) wifiLock?.release()
        }
    }

    private fun buildNotification(state: DownloadNotificationState): Notification {
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val launchIntent = packageManager.getLaunchIntentForPackage(packageName)
        val contentIntent = launchIntent?.let { PendingIntent.getActivity(this, 0, it, flags) }
        val pauseIntent = PendingIntent.getService(
            this, 1,
            Intent(this, DownloadForegroundService::class.java).setAction(ACTION_PAUSE_ALL),
            flags
        )
        val resumeIntent = PendingIntent.getService(
            this, 2,
            Intent(this, DownloadForegroundService::class.java).setAction(ACTION_RESUME_ALL),
            flags
        )
        val cancelIntent = PendingIntent.getService(
            this, 3,
            Intent(this, DownloadForegroundService::class.java).setAction(ACTION_CANCEL_ALL),
            flags
        )
        val title = if (state.activeCount > 0) "正在下载 ${state.activeCount} 个任务" else "LinkSwift 下载"
        val speedText = formatSpeed(state.totalSpeedBps)
        val text = if (state.totalBytes > 0L) {
            val percent = ((state.downloadedBytes * 100L) / state.totalBytes).coerceIn(0L, 100L)
            "$speedText · $percent% · ${formatBytes(state.downloadedBytes)} / ${formatBytes(state.totalBytes)}"
        } else {
            "$speedText · 正在获取文件信息"
        }
        val builder = Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_download)
            .setContentTitle(title)
            .setContentText(text)
            .setOnlyAlertOnce(true)
            .setOngoing(true)
            .setCategory(Notification.CATEGORY_PROGRESS)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
        if (contentIntent != null) builder.setContentIntent(contentIntent)
        if (state.totalBytes > 0L) {
            val percent = ((state.downloadedBytes * 100L) / state.totalBytes).coerceIn(0L, 100L).toInt()
            builder.setProgress(100, percent, false)
        } else {
            builder.setProgress(0, 0, true)
        }
        builder.addAction(
            Notification.Action.Builder(
                Icon.createWithResource(this, R.drawable.ic_notification_pause), "暂停", pauseIntent
            ).build()
        )
        builder.addAction(
            Notification.Action.Builder(
                Icon.createWithResource(this, R.drawable.ic_notification_play), "继续", resumeIntent
            ).build()
        )
        builder.addAction(
            Notification.Action.Builder(
                Icon.createWithResource(this, R.drawable.ic_notification_close), "取消", cancelIntent
            ).build()
        )
        return builder.build()
    }

    companion object {
        private const val TAG = "LinkSwiftDownloadService"
        const val CHANNEL_ID = "linkswift_downloads"
        const val NOTIFICATION_ID = 1001
        const val ACTION_UPDATE = "com.linkswift.download.action.UPDATE"
        const val ACTION_STOP = "com.linkswift.download.action.STOP"
        const val ACTION_PAUSE_ALL = "com.linkswift.download.action.PAUSE_ALL"
        const val ACTION_RESUME_ALL = "com.linkswift.download.action.RESUME_ALL"
        const val ACTION_CANCEL_ALL = "com.linkswift.download.action.CANCEL_ALL"
        private const val EXTRA_SPEED = "speed"
        private const val EXTRA_ACTIVE = "active"
        private const val EXTRA_DOWNLOADED = "downloaded"
        private const val EXTRA_TOTAL = "total"

        fun ensureChannel(context: Context) {
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                ?: return
            val channel = NotificationChannel(
                CHANNEL_ID,
                "下载进度",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "LinkSwift 正在进行的下载任务"
                setShowBadge(false)
            }
            manager.createNotificationChannel(channel)
        }

        fun startOrUpdate(context: Context, state: DownloadNotificationState) {
            ensureChannel(context)
            val intent = Intent(context, DownloadForegroundService::class.java)
                .setAction(ACTION_UPDATE)
                .putExtra(EXTRA_SPEED, state.totalSpeedBps)
                .putExtra(EXTRA_ACTIVE, state.activeCount)
                .putExtra(EXTRA_DOWNLOADED, state.downloadedBytes)
                .putExtra(EXTRA_TOTAL, state.totalBytes)
            try {
                context.startForegroundService(intent)
            } catch (e: Exception) {
                Log.w(TAG, "无法启动下载前台服务")
            }
        }

        fun stop(context: Context) {
            ensureChannel(context)
            val stopIntent = Intent(context, DownloadForegroundService::class.java)
                .setAction(ACTION_STOP)
            try {
                // Send ACTION_STOP instead of calling stopService() immediately so a
                // just-started service always gets its startForeground() call first.
                context.startForegroundService(stopIntent)
            } catch (_: Exception) {
                runCatching {
                    context.stopService(Intent(context, DownloadForegroundService::class.java))
                }
            }
        }

        private fun readState(intent: Intent?): DownloadNotificationState? {
            if (intent == null || !intent.hasExtra(EXTRA_ACTIVE)) return null
            return DownloadNotificationState(
                totalSpeedBps = intent.getLongExtra(EXTRA_SPEED, 0L),
                activeCount = intent.getIntExtra(EXTRA_ACTIVE, 0),
                downloadedBytes = intent.getLongExtra(EXTRA_DOWNLOADED, 0L),
                totalBytes = intent.getLongExtra(EXTRA_TOTAL, 0L)
            )
        }

        private fun formatSpeed(bytesPerSec: Long): String = "${formatBytes(bytesPerSec)}/s"

        private fun formatBytes(bytes: Long): String {
            if (bytes < 1024L) return "$bytes B"
            val kb = bytes / 1024.0
            if (kb < 1024.0) return String.format(java.util.Locale.US, "%.1f KB", kb)
            val mb = kb / 1024.0
            if (mb < 1024.0) return String.format(java.util.Locale.US, "%.1f MB", mb)
            return String.format(java.util.Locale.US, "%.2f GB", mb / 1024.0)
        }

        private const val RESUME_IDLE_CHECK_MS = 500L
    }
}

class AndroidDownloadNotifier(
    context: Context,
    private val clockMs: () -> Long = System::currentTimeMillis
) : DownloadNotifier {
    private val appContext = context.applicationContext
    private val lock = Any()
    private var lastNotifyMs = 0L
    private var lastActiveCount = -1
    private var wasActive = false

    override fun onActive(
        tasks: List<com.linkswift.core.model.DownloadTask>,
        totalSpeedBps: Long,
        activeCount: Int
    ) {
        val activeTasks = tasks.filter { it.isActive }
        val totalBytes = activeTasks.sumOf { it.totalBytes }
        val downloadedBytes = activeTasks.sumOf { it.downloadedBytes }
        val now = clockMs()
        synchronized(lock) {
            if (activeCount == lastActiveCount && now - lastNotifyMs < 800L) return
            lastNotifyMs = now
            lastActiveCount = activeCount
            wasActive = true
        }
        DownloadForegroundService.startOrUpdate(
            appContext,
            DownloadNotificationState(
                totalSpeedBps = totalSpeedBps,
                activeCount = activeCount,
                downloadedBytes = downloadedBytes,
                totalBytes = totalBytes
            )
        )
    }

    override fun onIdle() {
        val shouldStop = synchronized(lock) {
            val previous = wasActive
            wasActive = false
            lastActiveCount = -1
            previous
        }
        if (shouldStop) DownloadForegroundService.stop(appContext)
    }
}
