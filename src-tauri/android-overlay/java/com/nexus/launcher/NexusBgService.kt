package com.nexus.launcher

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.PorterDuff
import android.graphics.PorterDuffXfermode
import android.graphics.Rect
import android.net.Uri
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.provider.Settings
import androidx.core.app.NotificationCompat
import androidx.core.app.Person
import androidx.core.app.RemoteInput
import androidx.core.content.ContextCompat
import androidx.core.graphics.drawable.IconCompat
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap
import kotlin.math.min

class NexusBgService : Service() {

    companion object {
        const val CHANNEL_DROPS = "nexus_drops"
        const val CHANNEL_MESSAGES = "nexus_messages"
        const val CHANNEL_ALERTS = "nexus_alerts"

        const val NOTIF_ID_FG = 1001
        const val ACTION_START = "com.nexus.launcher.ACTION_START_BG"
        const val ACTION_STOP_DROPS = "com.nexus.launcher.ACTION_STOP_DROPS"
        const val ACTION_REQUEST_BATTERY = "com.nexus.launcher.ACTION_REQUEST_BATTERY"

        const val KEY_REPLY_TEXT = "key_reply_text"

        // In-memory avatar cache (capped cleanly) + per-conversation message history
        private val avatarCache = ConcurrentHashMap<String, Bitmap>()
        val dmHistory = ConcurrentHashMap<String, MutableList<DmLine>>()
        private var alertSeq = 3000

        data class DmLine(
            val sender: String,
            val text: String,
            val ts: Long,
            val isSelf: Boolean,
            val avatar: Bitmap? = null,
        )

        fun candidateIpcDirs(ctx: Context): List<File> {
            val dirs = mutableListOf<File>()
            try {
                dirs.add(File(ctx.filesDir, "android_ipc"))
            } catch (_: Throwable) {
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                try {
                    dirs.add(File(ctx.dataDir, "android_ipc"))
                } catch (_: Throwable) {
                }
            }
            return dirs.distinctBy { it.absolutePath }
        }

        fun ipcDir(ctx: Context): File {
            val candidates = candidateIpcDirs(ctx)
            val matched = candidates.firstOrNull { File(it, "ipc_ready").exists() }
                ?: candidates.firstOrNull { File(it, "events.jsonl").exists() }
                ?: candidates.first()
            if (!matched.exists()) matched.mkdirs()
            return matched
        }

        fun appendCommand(ctx: Context, obj: JSONObject) {
            val line = obj.toString() + "\n"
            val candidates = candidateIpcDirs(ctx)
            val ready = candidates.filter { File(it, "ipc_ready").exists() }
            val targets = if (ready.isNotEmpty()) ready else candidates
            for (dir in targets) {
                try {
                    if (!dir.exists()) dir.mkdirs()
                    File(dir, "replies.jsonl").appendText(line)
                } catch (_: Throwable) {
                }
            }
        }

        fun startSafely(ctx: Context) {
            try {
                val intent = Intent(ctx, NexusBgService::class.java).apply {
                    action = ACTION_START
                }
                ContextCompat.startForegroundService(ctx, intent)
            } catch (_: Throwable) {
            }
        }

        fun openBatteryOptimizationSettings(ctx: Context) {
            try {
                val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                        data = Uri.parse("package:${ctx.packageName}")
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                } else {
                    Intent(Settings.ACTION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                ctx.startActivity(intent)
            } catch (_: Throwable) {
                try {
                    ctx.startActivity(
                        Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
                            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    )
                } catch (_: Throwable) {
                }
            }
        }

        fun notificationIdForConv(convId: String): Int {
            return 2000 + (convId.hashCode() and 0x3FF)
        }

        fun createCircleBitmap(src: Bitmap): Bitmap {
            val size = min(src.width, src.height).coerceAtMost(192)
            val scaled = Bitmap.createScaledBitmap(src, size, size, true)
            val out = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
            val canvas = Canvas(out)
            val paint = Paint(Paint.ANTI_ALIAS_FLAG)
            val rect = Rect(0, 0, size, size)
            canvas.drawARGB(0, 0, 0, 0)
            canvas.drawCircle(size / 2f, size / 2f, size / 2f, paint)
            paint.xfermode = PorterDuffXfermode(PorterDuff.Mode.SRC_IN)
            canvas.drawBitmap(scaled, rect, rect, paint)
            return out
        }

        fun fetchCircleBitmap(urlStr: String?): Bitmap? {
            if (urlStr.isNullOrBlank() || !urlStr.startsWith("https://")) return null
            avatarCache[urlStr]?.let { return it }
            return try {
                val conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
                    connectTimeout = 5000
                    readTimeout = 5000
                    instanceFollowRedirects = true
                }
                if (conn.responseCode in 200..299) {
                    conn.inputStream.use { stream ->
                        val bmp = BitmapFactory.decodeStream(stream)
                        if (bmp != null) {
                            val circle = createCircleBitmap(bmp)
                            if (avatarCache.size > 40) avatarCache.clear()
                            avatarCache[urlStr] = circle
                            circle
                        } else null
                    }
                } else null
            } catch (_: Throwable) {
                null
            }
        }

        fun postMessagingNotification(
            ctx: Context,
            accountId: String,
            convId: String,
            toAccountId: String,
            senderName: String,
            avatar: Bitmap?,
            lines: List<DmLine>,
        ) {
            val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val notifId = notificationIdForConv(convId)

            val selfPerson = Person.Builder().setName("Sen").build()
            val style = NotificationCompat.MessagingStyle(selfPerson)
            for (l in lines.takeLast(6)) {
                val p = if (l.isSelf) {
                    selfPerson
                } else {
                    Person.Builder()
                        .setName(l.sender)
                        .apply {
                            if (l.avatar != null) {
                                setIcon(IconCompat.createWithBitmap(l.avatar))
                            }
                        }
                        .build()
                }
                style.addMessage(l.text, l.ts, p)
            }

            // Tap opens MainActivity
            val launchIntent = ctx.packageManager.getLaunchIntentForPackage(ctx.packageName)
                ?: Intent(ctx, MainActivity::class.java)
            launchIntent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            launchIntent.putExtra("open_tab", "social")
            val contentPi = PendingIntent.getActivity(
                ctx,
                notifId,
                launchIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )

            // Instagram-style inline quick reply (RemoteInput)
            val remoteInput = RemoteInput.Builder(KEY_REPLY_TEXT)
                .setLabel("Mesaj yaz...")
                .build()
            val replyIntent = Intent(ctx, SocialReplyReceiver::class.java).apply {
                action = SocialReplyReceiver.ACTION_REPLY
                putExtra("account_id", accountId)
                putExtra("conversation_id", convId)
                putExtra("to_account_id", toAccountId)
                putExtra("sender_name", senderName)
            }
            val replyFlags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
            } else {
                PendingIntent.FLAG_UPDATE_CURRENT
            }
            val replyPi = PendingIntent.getBroadcast(ctx, notifId + 10000, replyIntent, replyFlags)
            val replyAction = NotificationCompat.Action.Builder(
                android.R.drawable.ic_menu_send,
                "Yanıtla",
                replyPi,
            ).addRemoteInput(remoteInput)
                .setAllowGeneratedReplies(true)
                .build()

            val builder = NotificationCompat.Builder(ctx, CHANNEL_MESSAGES)
                .setSmallIcon(ctx.applicationInfo.icon)
                .setContentTitle(senderName)
                .setContentText(lines.lastOrNull()?.text ?: "")
                .setStyle(style)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setAutoCancel(true)
                .setContentIntent(contentPi)
                .addAction(replyAction)

            if (avatar != null) {
                builder.setLargeIcon(avatar)
            }

            nm.notify(notifId, builder.build())
        }
    }

    @Volatile
    private var running = false
    private var workerThread: Thread? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var dropsActive = false

    override fun onCreate() {
        super.onCreate()
        ensureChannels()
        val notif = buildIdleNotification()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIF_ID_FG, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            startForeground(NOTIF_ID_FG, notif)
        }
        acquireWakeLock()
        startWorker()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP_DROPS -> {
                appendCommand(this, JSONObject().put("type", "stop_drops"))
                dropsActive = false
                updateFgNotification(buildIdleNotification())
            }
            ACTION_REQUEST_BATTERY -> {
                openBatteryOptimizationSettings(this)
            }
            else -> {
                ensureChannels()
                acquireWakeLock()
                startWorker()
            }
        }
        return START_STICKY
    }

    override fun onDestroy() {
        running = false
        try {
            workerThread?.interrupt()
        } catch (_: Throwable) {
        }
        releaseWakeLock()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun acquireWakeLock() {
        try {
            if (wakeLock?.isHeld == true) return
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            wakeLock = pm.newWakeLock(
                PowerManager.PARTIAL_WAKE_LOCK,
                "NexusLauncher:BgMiner",
            ).apply {
                setReferenceCounted(false)
                acquire(12 * 60 * 60 * 1000L) // 12h renewable safety guard
            }
        } catch (_: Throwable) {
        }
    }

    private fun releaseWakeLock() {
        try {
            if (wakeLock?.isHeld == true) wakeLock?.release()
        } catch (_: Throwable) {
        }
        wakeLock = null
    }

    private fun ensureChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

        nm.createNotificationChannel(
            NotificationChannel(
                CHANNEL_DROPS,
                "Twitch Drops İlerlemesi",
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                description = "Arka planda çalışan Twitch Drops ilerleme çubuğu"
                setShowBadge(false)
            }
        )
        nm.createNotificationChannel(
            NotificationChannel(
                CHANNEL_MESSAGES,
                "Sosyal Mesajlar",
                NotificationManager.IMPORTANCE_HIGH,
            ).apply {
                description = "Epic / Fortnite arkadaş mesajları ve hızlı yanıt"
                enableVibration(true)
            }
        )
        nm.createNotificationChannel(
            NotificationChannel(
                CHANNEL_ALERTS,
                "Oyun & Ödül Bildirimleri",
                NotificationManager.IMPORTANCE_DEFAULT,
            ).apply {
                description = "Alınan droplar, ücretsiz oyunlar ve mağaza bildirimleri"
            }
        )
    }

    private fun openAppIntent(tab: String): PendingIntent {
        val intent = packageManager.getLaunchIntentForPackage(packageName)
            ?: Intent(this, MainActivity::class.java)
        intent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        intent.putExtra("open_tab", tab)
        return PendingIntent.getActivity(
            this,
            tab.hashCode(),
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun buildIdleNotification(): Notification {
        return NotificationCompat.Builder(this, CHANNEL_DROPS)
            .setSmallIcon(applicationInfo.icon)
            .setContentTitle("Nexus Launcher arka planda aktif")
            .setContentText("Sosyal mesajlar ve Twitch Drops izleniyor")
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setContentIntent(openAppIntent("home"))
            .build()
    }

    private fun buildDropProgressNotification(
        title: String,
        body: String,
        percent: Int,
        indeterminate: Boolean,
    ): Notification {
        val stopIntent = Intent(this, NexusBgService::class.java).apply {
            action = ACTION_STOP_DROPS
        }
        val stopPi = PendingIntent.getService(
            this,
            901,
            stopIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(this, CHANNEL_DROPS)
            .setSmallIcon(applicationInfo.icon)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setProgress(100, percent.coerceIn(0, 100), indeterminate)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setContentIntent(openAppIntent("drops"))
            .addAction(android.R.drawable.ic_media_pause, "Durdur", stopPi)
            .build()
    }

    private fun updateFgNotification(n: Notification) {
        try {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            nm.notify(NOTIF_ID_FG, n)
        } catch (_: Throwable) {
        }
    }

    private fun postAlertNotification(title: String, body: String, tab: String, imageUrl: String?) {
        try {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val bmp = fetchCircleBitmap(imageUrl)
            val b = NotificationCompat.Builder(this, CHANNEL_ALERTS)
                .setSmallIcon(applicationInfo.icon)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(NotificationCompat.BigTextStyle().bigText(body))
                .setAutoCancel(true)
                .setPriority(NotificationCompat.PRIORITY_DEFAULT)
                .setContentIntent(openAppIntent(tab))
            if (bmp != null) b.setLargeIcon(bmp)
            nm.notify(alertSeq++, b.build())
            if (alertSeq > 3500) alertSeq = 3000
        } catch (_: Throwable) {
        }
    }

    private fun startWorker() {
        if (running) return
        running = true
        workerThread = Thread({
            val offsets = HashMap<String, Long>()
            var lastWakeRefresh = System.currentTimeMillis()

            while (running) {
                try {
                    // Refresh WakeLock every 6h if service stays alive continuously
                    if (System.currentTimeMillis() - lastWakeRefresh > 6 * 3600 * 1000L) {
                        acquireWakeLock()
                        lastWakeRefresh = System.currentTimeMillis()
                    }

                    for (dir in candidateIpcDirs(this)) {
                        val eventsFile = File(dir, "events.jsonl")
                        if (!eventsFile.exists()) continue
                        val key = eventsFile.absolutePath
                        var offset = offsets[key] ?: 0L
                        val len = eventsFile.length()
                        if (len < offset) offset = 0L // file rotated/truncated
                        if (len > offset) {
                            eventsFile.inputStream().use { ins ->
                                if (offset > 0) ins.skip(offset)
                                val data = ins.readBytes()
                                offset += data.size
                                offsets[key] = offset
                                val text = String(data, Charsets.UTF_8)
                                for (rawLine in text.lineSequence()) {
                                    val line = rawLine.trim()
                                    if (line.isEmpty()) continue
                                    handleEventLine(line)
                                }
                            }
                        } else if (!offsets.containsKey(key)) {
                            offsets[key] = len
                        }
                    }
                    Thread.sleep(550L)
                } catch (_: InterruptedException) {
                    break
                } catch (_: Throwable) {
                    try {
                        Thread.sleep(1000L)
                    } catch (_: InterruptedException) {
                        break
                    }
                }
            }
        }, "nexus-ipc-worker").apply {
            isDaemon = true
            start()
        }
    }

    private fun handleEventLine(line: String) {
        val obj = try {
            JSONObject(line)
        } catch (_: Throwable) {
            return
        }
        when (obj.optString("type")) {
            "drop_progress" -> {
                val active = obj.optBoolean("active", false)
                if (!active) {
                    if (dropsActive) {
                        dropsActive = false
                        updateFgNotification(buildIdleNotification())
                    }
                    return
                }
                dropsActive = true
                val title = obj.optString("title", "Twitch Drops çalışıyor")
                val body = obj.optString("body", "İzleniyor...")
                val pct = obj.optInt("percent", 0)
                val indeterminate = obj.optBoolean("indeterminate", false)
                updateFgNotification(buildDropProgressNotification(title, body, pct, indeterminate))
            }
            "dm" -> {
                val accountId = obj.optString("account_id")
                val convId = obj.optString("conversation_id")
                val toAccountId = obj.optString("to_account_id")
                val senderName = obj.optString("sender_name", "Yeni Mesaj")
                val text = obj.optString("text", "")
                val avatarUrl = obj.optString("avatar_url").takeIf { it.isNotBlank() }
                if (convId.isBlank() || text.isBlank()) return

                val avatar = fetchCircleBitmap(avatarUrl)
                val list = dmHistory.getOrPut(convId) {
                    Collections.synchronizedList(mutableListOf())
                }
                list.add(
                    DmLine(
                        sender = senderName,
                        text = text,
                        ts = System.currentTimeMillis(),
                        isSelf = false,
                        avatar = avatar,
                    )
                )
                while (list.size > 6) list.removeAt(0)
                postMessagingNotification(
                    ctx = this,
                    accountId = accountId,
                    convId = convId,
                    toAccountId = toAccountId,
                    senderName = senderName,
                    avatar = avatar,
                    lines = list.toList(),
                )
            }
            "alert" -> {
                val title = obj.optString("title", "Nexus Launcher")
                val body = obj.optString("body", "")
                val tab = obj.optString("tab", "home")
                val imageUrl = obj.optString("image_url").takeIf { it.isNotBlank() }
                if (body.isNotBlank()) {
                    postAlertNotification(title, body, tab, imageUrl)
                }
            }
            "open_battery" -> {
                openBatteryOptimizationSettings(this)
            }
        }
    }
}
