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
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.min

/**
 * Lightweight notification & background mining controller for Nexus Launcher Mobile.
 *
 * - In normal usage (idle / listening for Social DMs, free games, server alerts):
 *   NO ForegroundService runs and NO persistent notification is shown. An in-process
 *   silent IPC watcher reads events from Rust and posts native notifications only when
 *   an actual message, claimed Twitch drop, or alert arrives.
 * - ONLY while Twitch Drops mining is actively running:
 *   Starts this ForegroundService on-demand with a PARTIAL_WAKE_LOCK and live progress
 *   bar so Android does not freeze mining when the screen is locked. The moment mining
 *   stops, the service & notification are removed immediately.
 */
class NexusBgService : Service() {

    companion object {
        const val CHANNEL_DROPS = "nexus_drops"
        const val CHANNEL_MESSAGES = "nexus_messages"
        const val CHANNEL_ALERTS = "nexus_alerts"

        const val NOTIF_ID_FG = 1001
        const val NOTIF_ACCENT_COLOR = 0xFF38BDF8.toInt()

        const val ACTION_START_DROPS = "com.nexus.launcher.ACTION_START_DROPS"
        const val ACTION_STOP_DROPS = "com.nexus.launcher.ACTION_STOP_DROPS"

        const val KEY_REPLY_TEXT = "key_reply_text"

        // In-memory avatar cache (capped cleanly) + per-conversation message history & avatars
        private val avatarCache = ConcurrentHashMap<String, Bitmap>()
        val dmHistory = ConcurrentHashMap<String, MutableList<DmLine>>()
        val convMeta = ConcurrentHashMap<String, ConvMeta>()
        private var alertSeq = 3000

        data class ConvMeta(
            val selfName: String,
            val selfAvatar: Bitmap?,
            val friendAvatar: Bitmap?,
        )

        private val watcherStarted = AtomicBoolean(false)

        @Volatile
        private var serviceRunning = false

        @Volatile
        private var dropsActive = false

        @Volatile
        private var latestDropTitle = "Twitch Drops çalışıyor"

        @Volatile
        private var latestDropBody = "İzleniyor..."

        @Volatile
        private var latestDropPercent = 0

        @Volatile
        private var latestDropIndeterminate = true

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

        fun ensureChannels(ctx: Context) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
            val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

            nm.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_DROPS,
                    "Twitch Drops İlerlemesi",
                    NotificationManager.IMPORTANCE_LOW,
                ).apply {
                    description = "Yalnızca Twitch Drops kasma aktifken görünen canlı ilerleme"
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
                    description = "Alınan droplar, ücretsiz oyunlar ve sunucu bildirimleri"
                }
            )
        }

        /**
         * Starts the silent in-process IPC watcher (NO ForegroundService, NO persistent
         * notification). Notifications appear strictly on real events (DM, drop, alert).
         */
        fun startSilentWatcher(ctx: Context) {
            val appCtx = ctx.applicationContext
            ensureChannels(appCtx)
            if (!watcherStarted.compareAndSet(false, true)) return

            Thread({
                val offsets = HashMap<String, Long>()
                while (true) {
                    try {
                        for (dir in candidateIpcDirs(appCtx)) {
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
                                        handleEventLine(appCtx, line)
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
            }, "nexus-ipc-watcher").apply {
                isDaemon = true
                start()
            }
        }

        private fun openAppIntent(ctx: Context, tab: String): PendingIntent {
            val intent = ctx.packageManager.getLaunchIntentForPackage(ctx.packageName)
                ?: Intent(ctx, MainActivity::class.java)
            intent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            intent.putExtra("open_tab", tab)
            return PendingIntent.getActivity(
                ctx,
                tab.hashCode(),
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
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

        fun buildDropProgressNotification(
            ctx: Context,
            title: String,
            body: String,
            percent: Int,
            indeterminate: Boolean,
        ): Notification {
            val stopIntent = Intent(ctx, NexusBgService::class.java).apply {
                action = ACTION_STOP_DROPS
            }
            val stopPi = PendingIntent.getService(
                ctx,
                901,
                stopIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            return NotificationCompat.Builder(ctx, CHANNEL_DROPS)
                .setSmallIcon(R.drawable.ic_stat_nexus)
                .setColor(NOTIF_ACCENT_COLOR)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(NotificationCompat.BigTextStyle().bigText(body))
                .setProgress(100, percent.coerceIn(0, 100), indeterminate)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setSilent(true)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setContentIntent(openAppIntent(ctx, "drops"))
                .addAction(android.R.drawable.ic_media_pause, "Durdur", stopPi)
                .build()
        }

        fun postMessagingNotification(
            ctx: Context,
            accountId: String,
            convId: String,
            toAccountId: String,
            senderName: String,
            friendAvatar: Bitmap?,
            selfName: String,
            selfAvatar: Bitmap?,
            lines: List<DmLine>,
        ) {
            ensureChannels(ctx)
            val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val notifId = notificationIdForConv(convId)

            val selfLabel = selfName.ifBlank { "Sen" }
            val selfPerson = Person.Builder()
                .setKey("self:$accountId")
                .setName(selfLabel)
                .apply {
                    if (selfAvatar != null) {
                        setIcon(IconCompat.createWithBitmap(selfAvatar))
                    }
                }
                .build()

            val style = NotificationCompat.MessagingStyle(selfPerson)
                .setConversationTitle(senderName)
                .setGroupConversation(false)

            for (l in lines.takeLast(6)) {
                val p = if (l.isSelf) {
                    selfPerson
                } else {
                    val peerBmp = l.avatar ?: friendAvatar
                    Person.Builder()
                        .setKey("peer:$toAccountId")
                        .setName(l.sender)
                        .apply {
                            if (peerBmp != null) {
                                setIcon(IconCompat.createWithBitmap(peerBmp))
                            }
                        }
                        .build()
                }
                style.addMessage(l.text, l.ts, p)
            }

            val contentPi = openAppIntent(ctx, "social")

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
                putExtra("self_name", selfLabel)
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

            val lastLine = lines.lastOrNull()
            val isSelfReply = lastLine?.isSelf == true
            val headerLargeIcon = if (isSelfReply) {
                selfAvatar ?: friendAvatar
            } else {
                friendAvatar
            }

            val builder = NotificationCompat.Builder(ctx, CHANNEL_MESSAGES)
                .setSmallIcon(R.drawable.ic_stat_nexus)
                .setColor(NOTIF_ACCENT_COLOR)
                .setContentTitle(senderName)
                .setContentText(lastLine?.text ?: "")
                .setStyle(style)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setAutoCancel(true)
                .setOnlyAlertOnce(isSelfReply)
                .setContentIntent(contentPi)
                .addAction(replyAction)

            if (headerLargeIcon != null) {
                builder.setLargeIcon(headerLargeIcon)
            }

            nm.notify(notifId, builder.build())
        }

        private fun postAlertNotification(
            ctx: Context,
            title: String,
            body: String,
            tab: String,
            imageUrl: String?,
        ) {
            try {
                ensureChannels(ctx)
                val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                val bmp = fetchCircleBitmap(imageUrl)
                val b = NotificationCompat.Builder(ctx, CHANNEL_ALERTS)
                    .setSmallIcon(R.drawable.ic_stat_nexus)
                    .setColor(NOTIF_ACCENT_COLOR)
                    .setContentTitle(title)
                    .setContentText(body)
                    .setStyle(NotificationCompat.BigTextStyle().bigText(body))
                    .setAutoCancel(true)
                    .setPriority(NotificationCompat.PRIORITY_DEFAULT)
                    .setContentIntent(openAppIntent(ctx, tab))
                if (bmp != null) b.setLargeIcon(bmp)
                nm.notify(alertSeq++, b.build())
                if (alertSeq > 3500) alertSeq = 3000
            } catch (_: Throwable) {
            }
        }

        private fun handleEventLine(ctx: Context, line: String) {
            val obj = try {
                JSONObject(line)
            } catch (_: Throwable) {
                return
            }
            when (obj.optString("type")) {
                "drop_progress" -> {
                    val active = obj.optBoolean("active", false)
                    val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                    if (!active) {
                        dropsActive = false
                        try {
                            ctx.stopService(Intent(ctx, NexusBgService::class.java))
                        } catch (_: Throwable) {
                        }
                        try {
                            nm.cancel(NOTIF_ID_FG)
                        } catch (_: Throwable) {
                        }
                        return
                    }
                    dropsActive = true
                    latestDropTitle = obj.optString("title", "Twitch Drops çalışıyor")
                    latestDropBody = obj.optString("body", "İzleniyor...")
                    latestDropPercent = obj.optInt("percent", 0)
                    latestDropIndeterminate = obj.optBoolean("indeterminate", false)

                    if (!serviceRunning) {
                        try {
                            val intent = Intent(ctx, NexusBgService::class.java).apply {
                                action = ACTION_START_DROPS
                            }
                            ContextCompat.startForegroundService(ctx, intent)
                        } catch (_: Throwable) {
                        }
                    } else {
                        try {
                            nm.notify(
                                NOTIF_ID_FG,
                                buildDropProgressNotification(
                                    ctx,
                                    latestDropTitle,
                                    latestDropBody,
                                    latestDropPercent,
                                    latestDropIndeterminate,
                                ),
                            )
                        } catch (_: Throwable) {
                        }
                    }
                }
                "dm" -> {
                    val accountId = obj.optString("account_id")
                    val convId = obj.optString("conversation_id")
                    val toAccountId = obj.optString("to_account_id")
                    val senderName = obj.optString("sender_name", "Yeni Mesaj")
                    val text = obj.optString("text", "")
                    val avatarUrl = obj.optString("avatar_url").takeIf { it.isNotBlank() }
                    val selfName = obj.optString("self_name").ifBlank { "Sen" }
                    val selfAvatarUrl = obj.optString("self_avatar_url").takeIf { it.isNotBlank() }
                    if (convId.isBlank() || text.isBlank()) return

                    val friendAvatar = fetchCircleBitmap(avatarUrl)
                    val selfAvatar = fetchCircleBitmap(selfAvatarUrl) ?: convMeta[convId]?.selfAvatar
                    convMeta[convId] = ConvMeta(
                        selfName = selfName,
                        selfAvatar = selfAvatar,
                        friendAvatar = friendAvatar ?: convMeta[convId]?.friendAvatar,
                    )

                    val list = dmHistory.getOrPut(convId) {
                        Collections.synchronizedList(mutableListOf())
                    }
                    list.add(
                        DmLine(
                            sender = senderName,
                            text = text,
                            ts = System.currentTimeMillis(),
                            isSelf = false,
                            avatar = friendAvatar,
                        )
                    )
                    while (list.size > 6) list.removeAt(0)
                    postMessagingNotification(
                        ctx = ctx,
                        accountId = accountId,
                        convId = convId,
                        toAccountId = toAccountId,
                        senderName = senderName,
                        friendAvatar = friendAvatar ?: convMeta[convId]?.friendAvatar,
                        selfName = selfName,
                        selfAvatar = selfAvatar,
                        lines = list.toList(),
                    )
                }
                "alert" -> {
                    val title = obj.optString("title", "Nexus Launcher")
                    val body = obj.optString("body", "")
                    val tab = obj.optString("tab", "home")
                    val imageUrl = obj.optString("image_url").takeIf { it.isNotBlank() }
                    if (body.isNotBlank()) {
                        postAlertNotification(ctx, title, body, tab, imageUrl)
                    }
                }
                "open_battery" -> {
                    openBatteryOptimizationSettings(ctx)
                }
            }
        }
    }

    private var wakeLock: PowerManager.WakeLock? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        ensureChannels(this)
        when (intent?.action) {
            ACTION_STOP_DROPS -> {
                dropsActive = false
                appendCommand(this, JSONObject().put("type", "stop_drops"))
                stopForegroundCleanly()
                return START_NOT_STICKY
            }
            ACTION_START_DROPS -> {
                val notif = buildDropProgressNotification(
                    this,
                    latestDropTitle,
                    latestDropBody,
                    latestDropPercent,
                    latestDropIndeterminate,
                )
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    startForeground(NOTIF_ID_FG, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
                } else {
                    startForeground(NOTIF_ID_FG, notif)
                }
                if (!dropsActive) {
                    stopForegroundCleanly()
                    return START_NOT_STICKY
                }
                serviceRunning = true
                acquireWakeLock()
                return START_NOT_STICKY
            }
            else -> {
                stopForegroundCleanly()
                return START_NOT_STICKY
            }
        }
    }

    override fun onDestroy() {
        serviceRunning = false
        releaseWakeLock()
        try {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            nm.cancel(NOTIF_ID_FG)
        } catch (_: Throwable) {
        }
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun stopForegroundCleanly() {
        serviceRunning = false
        releaseWakeLock()
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_REMOVE)
            } else {
                @Suppress("DEPRECATION")
                stopForeground(true)
            }
        } catch (_: Throwable) {
        }
        try {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            nm.cancel(NOTIF_ID_FG)
        } catch (_: Throwable) {
        }
        stopSelf()
    }

    private fun acquireWakeLock() {
        try {
            if (wakeLock?.isHeld == true) return
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            wakeLock = pm.newWakeLock(
                PowerManager.PARTIAL_WAKE_LOCK,
                "NexusLauncher:TwitchDropsMiner",
            ).apply {
                setReferenceCounted(false)
                acquire(12 * 60 * 60 * 1000L) // 12h safety guard while drops are actively mining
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
}
