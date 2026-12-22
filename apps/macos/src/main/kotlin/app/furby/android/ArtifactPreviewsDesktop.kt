package app.furby.android

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.awt.SwingPanel
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.unit.dp
import java.io.File
import java.io.StringReader
import java.util.regex.Pattern
import javax.swing.JEditorPane
import javax.swing.JScrollPane
import javax.swing.text.Document
import javax.swing.text.html.HTMLDocument
import javax.swing.text.html.HTMLEditorKit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext

object SanitizedHtmlViewer {
    private val blockedElements =
        Pattern.compile(
            """<(script|iframe|object|embed|applet|meta|link|base|form)\b[^>]*>([\s\S]*?</\1>)?""",
            Pattern.CASE_INSENSITIVE,
        )
    private val closingForms = Pattern.compile("""</form\s*>""", Pattern.CASE_INSENSITIVE)
    private val inlineHandlers =
        Pattern.compile(
            """\son[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)""",
            Pattern.CASE_INSENSITIVE,
        )
    private val externalUrls =
        Pattern.compile(
            """(href|src)\s*=\s*(?:"\s*(?:javascript:|https?:|file:|ftp:)[^"]*"|'\s*(?:javascript:|https?:|file:|ftp:)[^']*')""",
            Pattern.CASE_INSENSITIVE,
        )
    private val cssUrls = Pattern.compile("""url\s*\([^)]*\)""", Pattern.CASE_INSENSITIVE)

    @JvmStatic
    fun sanitize(html: String): String {
        var cleaned = blockedElements.matcher(html).replaceAll("")
        cleaned = closingForms.matcher(cleaned).replaceAll("")
        cleaned = inlineHandlers.matcher(cleaned).replaceAll("")
        cleaned = externalUrls.matcher(cleaned).replaceAll("$1=\"#\"")
        cleaned = cssUrls.matcher(cleaned).replaceAll("none")
        return "<html><body style='font-family: sans-serif; padding: 12px;'>$cleaned</body></html>"
    }

    @JvmStatic
    fun createPane(html: String): JEditorPane {
        val kit =
            object : HTMLEditorKit() {
                override fun createDefaultDocument(): Document =
                    (super.createDefaultDocument() as HTMLDocument).apply {
                        asynchronousLoadPriority = -1
                        putProperty("IgnoreCharsetDirective", true)
                    }
            }
        val pane =
            JEditorPane().apply {
                isEditable = false
                putClientProperty(JEditorPane.HONOR_DISPLAY_PROPERTIES, true)
                editorKit = kit
            }
        val doc = kit.createDefaultDocument()
        kit.read(StringReader(sanitize(html)), doc, 0)
        pane.document = doc
        pane.caretPosition = 0
        return pane
    }

    @JvmStatic
    fun plainText(pane: JEditorPane): String =
        pane.document.getText(0, pane.document.length)
}

@Composable
internal fun ArtifactHtmlPreview(html: String) {
    val result = remember(html) { runCatching { JScrollPane(SanitizedHtmlViewer.createPane(html)) } }
    val scrollPane = result.getOrNull()
    if (scrollPane == null) {
        Text(
            "This document could not be previewed. You can save its original.",
            color = Apricot,
        )
    } else {
        SwingPanel(factory = { scrollPane }, modifier = Modifier.fillMaxWidth().height(600.dp))
    }
}

@Composable
internal fun ArtifactAudioPreview(
    file: File,
    name: String,
    autoPlay: Boolean = false,
    onAutoPlay: () -> Unit = {},
) = DesktopMedia(file, name, false, autoPlay, onAutoPlay)

@Composable
internal fun ArtifactVideoPreview(
    file: File,
    name: String,
    autoPlay: Boolean = false,
    onAutoPlay: () -> Unit = {},
) = DesktopMedia(file, name, true, autoPlay, onAutoPlay)

@Composable
private fun DesktopMedia(
    file: File,
    name: String,
    video: Boolean,
    autoPlay: Boolean,
    onAutoPlay: () -> Unit,
) {
    var player by remember(file) { mutableStateOf<NativeMediaPlayer?>(null) }
    var frame by remember(file) { mutableStateOf<ImageBitmap?>(null) }
    var ready by remember(file) { mutableStateOf(false) }
    var playing by remember(file) { mutableStateOf(false) }
    var duration by remember(file) { mutableDoubleStateOf(0.0) }
    var position by remember(file) { mutableDoubleStateOf(0.0) }
    var error by remember(file) { mutableStateOf<String?>(null) }
    val owner = androidx.lifecycle.compose.LocalLifecycleOwner.current
    DisposableEffect(owner, player) {
        val observer =
            androidx.lifecycle.LifecycleEventObserver { _, event ->
                if (event == androidx.lifecycle.Lifecycle.Event.ON_STOP) {
                    player?.pause()
                    playing = false
                }
            }
        owner.lifecycle.addObserver(observer)
        onDispose { owner.lifecycle.removeObserver(observer) }
    }
    val played by rememberUpdatedState(onAutoPlay)
    suspend fun updateVideoFrame(active: NativeMediaPlayer) {
        if (!video) return
        val bitmap =
            withContext(Dispatchers.IO) {
                val tmp = File.createTempFile("furby-vframe-", ".png")
                try {
                    if (active.renderFramePng(tmp) && tmp.length() > 0)
                        decodeImage(tmp.readBytes(), 960).asImageBitmap()
                    else null
                } catch (_: Exception) {
                    null
                } finally {
                    tmp.delete()
                }
            }
        if (bitmap != null) frame = bitmap
    }
    LaunchedEffect(file) {
        try {
            val opened = withContext(Dispatchers.IO) { NativeMediaPlayer.open(file) }
            player = opened
            duration = opened.durationMs.toDouble()
            updateVideoFrame(opened)
            ready = true
            if (autoPlay) {
                opened.play()
                playing = true
                played()
            }
        } catch (_: Throwable) {
            error = "This media file could not be opened."
        }
    }
    DisposableEffect(file) {
        onDispose {
            player?.close()
            player = null
        }
    }
    LaunchedEffect(playing, player) {
        val active = player ?: return@LaunchedEffect
        while (playing) {
            position = active.positionMs.toDouble()
            updateVideoFrame(active)
            if (active.ended) {
                playing = false
                position = duration
                break
            }
            delay(150)
        }
    }
    SoftCard {
        Text(name, style = MaterialTheme.typography.titleMedium)
        if (video) {
            Box(
                Modifier.fillMaxWidth().height(300.dp).background(Color.Black, RoundedCornerShape(12.dp)),
                contentAlignment = Alignment.Center,
            ) {
                frame?.let {
                    Image(
                        it,
                        contentDescription = name,
                        modifier = Modifier.fillMaxSize(),
                        contentScale = ContentScale.Fit,
                    )
                }
            }
        }
        if (!ready && error == null) LinearProgressIndicator(Modifier.fillMaxWidth())
        Slider(
            position.toFloat(),
            {
                position = it.toDouble()
                player?.seekMs(position.toLong())
            },
            valueRange = 0f..duration.coerceAtLeast(1.0).toFloat(),
            enabled = ready && error == null,
        )
        Text(
            "${mediaTime(position)} / ${mediaTime(duration)}",
            color = Stone,
            style = MaterialTheme.typography.bodySmall,
        )
        Button(
            onClick = {
                val active = player ?: return@Button
                if (playing) {
                    active.pause()
                    playing = false
                } else {
                    if (position >= duration) {
                        active.seekMs(0L)
                        position = 0.0
                    }
                    active.play()
                    playing = true
                }
            },
            enabled = ready && error == null,
        ) {
            Text(
                if (playing) "Pause ${if(video)"video"else"audio"}"
                else "Play ${if(video)"video"else"audio"}"
            )
        }
        error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
    }
}

private fun mediaTime(ms: Double) =
    "${ms.toLong()/60000}:" + (ms.toLong() / 1000 % 60).toString().padStart(2, '0')
