package app.furby.android

import android.Manifest
import android.app.*
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.os.Build
import android.os.IBinder
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Canvas as ComposeCanvas
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.graphics.drawscope.CanvasDrawScope
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.LayoutDirection
import androidx.core.app.NotificationCompat
import androidx.core.app.Person
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.core.graphics.drawable.IconCompat
import kotlinx.coroutines.*
import org.json.JSONObject

/** User-started, visible connection to the owner's paired computer. Never executes agent work. */
class BackgroundConnectionService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var job: Job? = null
    private var connection: BackgroundNoticeConnection? = null
    @Volatile private var epoch = 0
    private lateinit var settings: BackgroundSettings

    companion object {
        const val STATUS_CHANNEL = "furby-connection"
        const val ATTENTION_CHANNEL = "furby-attention"
        const val RICH_ATTENTION_CHANNEL = "furby-updates"
        const val STATUS_ID = 4100
        const val STOP = "app.furby.android.STOP_CONNECTION"
        const val INSTALLATION = "furbyNotificationInstallation"
        const val NOTICE = "furbyNotificationSequence"
        const val BATCH = "furbyNotificationBatch"

        fun allowed(context: Context): Boolean {
            val manager = context.getSystemService(NotificationManager::class.java)
            return manager.areNotificationsEnabled() &&
                (Build.VERSION.SDK_INT < 33 ||
                    ContextCompat.checkSelfPermission(
                        context,
                        Manifest.permission.POST_NOTIFICATIONS,
                    ) == PackageManager.PERMISSION_GRANTED) &&
                manager.getNotificationChannel(ATTENTION_CHANNEL)?.importance !=
                    NotificationManager.IMPORTANCE_NONE &&
                manager.getNotificationChannel(RICH_ATTENTION_CHANNEL)?.importance !=
                    NotificationManager.IMPORTANCE_NONE
        }

        fun start(context: Context, installation: String) {
            if (!allowed(context)) {
                stop(context)
                BackgroundSettings(context)
                    .stop("Notifications are off · open Android settings to allow alerts")
                throw IllegalStateException(
                    "Allow Furby notifications before keeping the connection running."
                )
            }
            val settings = BackgroundSettings(context)
            settings.enable(installation)
            try {
                ContextCompat.startForegroundService(
                    context,
                    Intent(context, BackgroundConnectionService::class.java),
                )
            } catch (e: Exception) {
                settings.stop("Open Furby and start the connection again")
                throw e
            }
        }

        fun stop(context: Context) {
            BackgroundSettings(context).stop()
            context.stopService(Intent(context, BackgroundConnectionService::class.java))
        }

        fun refresh(context: Context, installation: String) {
            if (!BackgroundSettings(context).enabled(installation)) return
            if (!allowed(context)) {
                stop(context)
                BackgroundSettings(context)
                    .stop("Notifications are off · open Android settings to allow alerts")
            } else start(context, installation)
        }
    }

    override fun onCreate() {
        super.onCreate()
        settings = BackgroundSettings(this)
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(
            NotificationChannel(
                    STATUS_CHANNEL,
                    "Furby connection",
                    NotificationManager.IMPORTANCE_LOW,
                )
                .apply {
                    description =
                        "Visible status and stop control for the connection to your server"
                    setShowBadge(false)
                }
        )
        manager.createNotificationChannel(
            NotificationChannel(
                    ATTENTION_CHANNEL,
                    "Furby quiet alerts",
                    NotificationManager.IMPORTANCE_HIGH,
                )
                .apply {
                    description = "Alerts without message text previews"
                    lockscreenVisibility = Notification.VISIBILITY_PRIVATE
                }
        )
        manager.createNotificationChannel(
            NotificationChannel(
                    RICH_ATTENTION_CHANNEL,
                    "Furby updates",
                    NotificationManager.IMPORTANCE_HIGH,
                )
                .apply {
                    description = "Readable message, draft and approval previews from Furby"
                    lockscreenVisibility = Notification.VISIBILITY_PUBLIC
                }
        )
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == STOP) {
            settings.stop()
            stopSelf()
            return START_NOT_STICKY
        }
        val session = Credentials(this).load()
        val installation = session?.optionalText("installationId")
        if (
            session == null ||
                installation == null ||
                session.optionalText("pairingId") != null ||
                !settings.enabled(installation) ||
                !allowed(this)
        ) {
            settings.stop("Notifications are off or this phone needs pairing")
            stopSelf()
            return START_NOT_STICKY
        }
        try {
            ServiceCompat.startForeground(
                this,
                STATUS_ID,
                statusNotification("Connecting"),
                if (Build.VERSION.SDK_INT >= 29)
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE
                else 0,
            )
        } catch (_: Exception) {
            settings.stop("Open Furby and start the connection again")
            stopSelf()
            return START_NOT_STICKY
        }
        val generation = ++epoch
        connection?.close()
        job?.cancel()
        job = scope.launch { connect(session, installation, generation) }
        return START_STICKY
    }

    private fun current(session: JSONObject, installation: String, generation: Int): Boolean {
        if (generation != epoch || !settings.enabled(installation) || !allowed(this)) return false
        val saved = Credentials(this).load() ?: return false
        return saved.optionalText("installationId") == installation &&
            saved.optionalText("server") == session.optionalText("server") &&
            saved.optionalText("token") == session.optionalText("token")
    }

    private fun update(installation: String, value: String) {
        settings.status(installation, value)
        getSystemService(NotificationManager::class.java)
            .notify(STATUS_ID, statusNotification(value))
    }

    private suspend fun connect(session: JSONObject, installation: String, generation: Int) {
        val runner =
            BackgroundNoticeConnection(
                settings,
                session,
                installation,
                { current(session, installation, generation) },
                { android.os.SystemClock.elapsedRealtime() },
                { update(installation, it) },
                { postAttention(installation, it) },
                { postBatch(installation, it) },
            )
        connection = runner
        try {
            runner.run()
        } finally {
            runner.close()
            if (connection === runner) connection = null
            if (generation == epoch) {
                if (settings.enabled(installation))
                    settings.stop("Connection stopped · open Furby to reconnect")
                stopSelf()
            }
        }
    }

    private fun openIntent(
        installation: String? = null,
        seq: Long = 0,
        batch: String? = null,
    ): PendingIntent {
        val intent =
            Intent(this, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        if (installation != null) {
            intent.putExtra(INSTALLATION, installation)
            intent.putExtra(NOTICE, seq)
            intent.data = android.net.Uri.parse("furby-notice:$installation:$seq")
        }
        if (installation != null && batch != null) {
            intent.putExtra(BATCH, batch)
            intent.data = android.net.Uri.parse("furby-notice:$installation:batch:$batch")
        }
        return PendingIntent.getActivity(
            this,
            0,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun statusNotification(value: String): Notification {
        val stop =
            PendingIntent.getService(
                this,
                0,
                Intent(this, BackgroundConnectionService::class.java).setAction(STOP),
                PendingIntent.FLAG_IMMUTABLE,
            )
        return NotificationCompat.Builder(this, STATUS_CHANNEL)
            .setSmallIcon(R.drawable.ic_notification_furby)
            .setContentTitle(if (value == "Connected") "Furby connected" else "Furby connection")
            .setContentText(value)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setContentIntent(openIntent())
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .addAction(0, "Stop connection", stop)
            .build()
    }

    private fun renderAvatarBitmap(look: Look?): Bitmap? =
        runCatching {
            if (look == null) return null
            val catalog = CharacterCatalog.load(this)
            val spec = catalog.shape(look.shape)
            val color =
                runCatching { Color(parseArgb(look.color)) }.getOrDefault(BaseApricot)
            val image = ImageBitmap(128, 128)
            val canvas = ComposeCanvas(image)
            CanvasDrawScope().draw(Density(1f), LayoutDirection.Ltr, canvas, Size(128f, 128f)) {
                scale(1.28f, 1.28f, pivot = Offset.Zero) {
                    val w = 100f
                    val h = 100f
                    if (spec != null) drawProduceBody(spec, color)
                    else {
                        val p =
                            Path().apply {
                                moveTo(w * .12f, h * .78f)
                                cubicTo(-w * .01f, h * .35f, w * .28f, h * .15f, w * .51f, h * .18f)
                                cubicTo(w * .81f, h * .13f, w * 1.05f, h * .54f, w * .88f, h * .78f)
                                cubicTo(w * .8f, h * .91f, w * .23f, h * .94f, w * .12f, h * .78f)
                                close()
                            }
                        drawPath(p, color)
                        drawLine(
                            color,
                            Offset(w * .48f, h * .19f),
                            Offset(w * .57f, h * .06f),
                            w * .06f,
                            StrokeCap.Round,
                        )
                    }
                    drawCharacterFace(
                        look,
                        spec?.faceX ?: 52f,
                        spec?.faceY ?: 48f,
                        spec?.faceScale ?: 1f,
                        0f,
                        false,
                    )
                }
            }
            image.asAndroidBitmap().copy(Bitmap.Config.ARGB_8888, false)
        }
            .getOrNull()

    private fun postAttention(installation: String, seq: Long) {
        check(allowed(this)) { "Notifications are disabled" }
        val notification =
            NotificationCompat.Builder(this, ATTENTION_CHANNEL)
                .setSmallIcon(R.drawable.ic_notification_furby)
                .setContentTitle("Furby needs your attention")
                .setContentText("Open Furby to review a saved update.")
                .setContentIntent(openIntent(installation, seq))
                .setAutoCancel(true)
                .setOnlyAlertOnce(true)
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .build()
        getSystemService(NotificationManager::class.java)
            .notify("$installation:$seq", 4200, notification)
    }

    private fun postBatch(installation: String, batch: NoticeBatch) {
        check(allowed(this)) { "Notifications are disabled" }
        val name = if (batch.showNames) batch.displayName else "Furby"
        val count = batch.availableCount
        val fallbackTitle = if (count == 1) "$name has an update" else "$name has $count updates"
        val fallbackBody =
            if (batch.mode == "digest") "Your routine updates are ready to review."
            else "Open Furby to review saved updates."
        val preview = batch.preview
        val intent = openIntent(installation, batch = batch.id)
        val redacted =
            NotificationCompat.Builder(this, ATTENTION_CHANNEL)
                .setSmallIcon(R.drawable.ic_notification_furby)
                .setContentTitle(fallbackTitle)
                .setContentText(fallbackBody)
                .setContentIntent(intent)
                .setAutoCancel(true)
                .build()
        val notice =
            if (preview != null) {
                val avatar = renderAvatarBitmap(preview.senderLook)
                val timestamp =
                    runCatching { java.time.Instant.parse(batch.createdAt).toEpochMilli() }
                        .getOrElse { System.currentTimeMillis() }
                val builder =
                    NotificationCompat.Builder(this, RICH_ATTENTION_CHANNEL)
                        .setSmallIcon(R.drawable.ic_notification_furby)
                        .setContentTitle(preview.headline)
                        .setContentText(preview.body)
                        .setWhen(timestamp)
                        .setShowWhen(true)
                        .setContentIntent(intent)
                        .setAutoCancel(true)
                        .setOnlyAlertOnce(true)
                        .setCategory(
                            if (batch.category == "needs-input") NotificationCompat.CATEGORY_MESSAGE
                            else NotificationCompat.CATEGORY_STATUS
                        )
                        .setPriority(NotificationCompat.PRIORITY_HIGH)
                        .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                        .setPublicVersion(redacted)
                if (avatar != null) {
                    builder.setLargeIcon(avatar)
                }
                if (preview.lines.size > 1) {
                    val inbox =
                        NotificationCompat.InboxStyle().setBigContentTitle(preview.headline)
                    for (line in preview.lines) inbox.addLine(line)
                    builder.setStyle(inbox)
                } else {
                    val personBuilder = Person.Builder().setName(preview.senderName)
                    if (avatar != null) {
                        personBuilder.setIcon(IconCompat.createWithBitmap(avatar))
                    }
                    val person = personBuilder.build()
                    val messaging =
                        NotificationCompat.MessagingStyle(person)
                            .addMessage(preview.body, timestamp, person)
                    if (preview.headline != preview.senderName) {
                        messaging.setConversationTitle(preview.headline)
                    }
                    builder.setStyle(messaging)
                }
                builder.build()
            } else {
                NotificationCompat.Builder(this, ATTENTION_CHANNEL)
                    .setSmallIcon(R.drawable.ic_notification_furby)
                    .setContentTitle(fallbackTitle)
                    .setContentText(fallbackBody)
                    .setContentIntent(intent)
                    .setAutoCancel(true)
                    .setOnlyAlertOnce(true)
                    .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                    .build()
            }
        getSystemService(NotificationManager::class.java)
            .notify("$installation:batch:${batch.id}", 4200, notice)
    }

    override fun onDestroy() {
        epoch++
        connection?.close()
        job?.cancel()
        scope.cancel()
        stopForeground(STOP_FOREGROUND_REMOVE)
        super.onDestroy()
    }
}
