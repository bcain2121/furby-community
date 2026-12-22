package app.furby.android

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels

class MainActivity : ComponentActivity() {
    private val model by viewModels<FurbyViewModel>()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Desktop takeover viewer, offered only while the server advertises it. The same process-wide
        // instance on every recreation; the view model outlives recreation and detaches itself.
        model.attachDesktopSurface(DesktopSurfaceEntry.surface(applicationContext))
        enableEdgeToEdge()
        setContent { FurbyClientTheme(this) { FurbyApp(model) } }
        notification(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        notification(intent)
    }

    private fun notification(intent: Intent?) {
        intent?.getStringExtra(BackgroundConnectionService.INSTALLATION)?.let { installation ->
            val batch = intent.getStringExtra(BackgroundConnectionService.BATCH)
            if (batch != null) model.openNotificationBatch(installation, batch)
            else
                model.openNotification(
                    installation,
                    intent.getLongExtra(BackgroundConnectionService.NOTICE, 0),
                )
        }
    }

    override fun onStart() {
        super.onStart()
        Credentials(this).load()?.let { session ->
            session.optionalText("installationId")?.let { id ->
                runCatching { BackgroundConnectionService.refresh(this, id) }
            }
        }
    }

    override fun onResume() {
        super.onResume()
        ConversationVisibility.resumed(true)
    }

    override fun onPause() {
        ConversationVisibility.resumed(false)
        super.onPause()
    }
}
