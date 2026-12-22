package app.furby.android

import android.media.MediaPlayer
import android.net.Uri
import android.widget.MediaController
import android.widget.VideoView
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import java.io.File
import kotlinx.coroutines.delay

@Composable
internal fun ArtifactAudioPreview(
    file: File,
    name: String,
    autoPlay: Boolean = false,
    onAutoPlay: () -> Unit = {},
) {
    val player = remember(file.absolutePath) { MediaPlayer() }
    val lifecycle = LocalLifecycleOwner.current
    var ready by remember(file) { mutableStateOf(false) }
    var playing by remember(file) { mutableStateOf(false) }
    var duration by remember(file) { mutableIntStateOf(0) }
    var position by remember(file) { mutableIntStateOf(0) }
    var error by remember(file) { mutableStateOf<String?>(null) }
    DisposableEffect(player, lifecycle) {
        player.setOnPreparedListener {
            duration = it.duration
            ready = true
            if (autoPlay) {
                it.start()
                playing = true
                onAutoPlay()
            }
        }
        player.setOnCompletionListener {
            playing = false
            position = duration
        }
        player.setOnErrorListener { _, _, _ ->
            error = "This audio could not be played on this phone."
            playing = false
            true
        }
        try {
            player.setDataSource(file.absolutePath)
            player.prepareAsync()
        } catch (_: Exception) {
            error = "This audio could not be opened."
        }
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_STOP) {
                runCatching { player.pause() }
                playing = false
            }
        }
        lifecycle.lifecycle.addObserver(observer)
        onDispose {
            lifecycle.lifecycle.removeObserver(observer)
            player.release()
        }
    }
    LaunchedEffect(playing, player) {
        while (playing) {
            position = runCatching { player.currentPosition }.getOrDefault(position)
            delay(250)
        }
    }
    SoftCard {
        Text(name, style = MaterialTheme.typography.titleMedium)
        if (!ready && error == null) LinearProgressIndicator(Modifier.fillMaxWidth())
        Slider(
            position.toFloat(),
            onValueChange = {
                position = it.toInt()
                if (ready) player.seekTo(position)
            },
            valueRange = 0f..duration.coerceAtLeast(1).toFloat(),
            enabled = ready && error == null,
        )
        Text(
            "${mediaTime(position)} / ${mediaTime(duration)}",
            color = Stone,
            style = MaterialTheme.typography.bodySmall,
        )
        Button(
            onClick = {
                if (playing) player.pause()
                else {
                    if (position >= duration) player.seekTo(0)
                    player.start()
                }
                playing = !playing
            },
            enabled = ready && error == null,
        ) {
            Text(if (playing) "Pause audio" else "Play audio")
        }
        error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
    }
}

private fun mediaTime(ms: Int) = "${ms/60000}:" + (ms / 1000 % 60).toString().padStart(2, '0')

@Composable
internal fun ArtifactVideoPreview(
    file: File,
    name: String,
    autoPlay: Boolean = false,
    onAutoPlay: () -> Unit = {},
) {
    val context = LocalContext.current
    val lifecycle = LocalLifecycleOwner.current
    val view = remember(file.absolutePath) { VideoView(context) }
    val played by rememberUpdatedState(onAutoPlay)
    val shouldAutoPlay by rememberUpdatedState(autoPlay)
    var error by remember(file) { mutableStateOf<String?>(null) }
    DisposableEffect(view, lifecycle) {
        val controls = MediaController(context)
        controls.setAnchorView(view)
        view.setMediaController(controls)
        view.contentDescription = "Video preview of $name"
        view.setOnPreparedListener {
            if (shouldAutoPlay) {
                view.start()
                played()
            } else {
                view.seekTo(1)
            }
            controls.show(0)
        }
        view.setOnErrorListener { _, _, _ ->
            error = "This video could not be played on this phone."
            true
        }
        view.setVideoURI(Uri.fromFile(file))
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_STOP) view.pause()
        }
        lifecycle.lifecycle.addObserver(observer)
        onDispose {
            lifecycle.lifecycle.removeObserver(observer)
            controls.hide()
            view.stopPlayback()
        }
    }
    Column {
        AndroidView(
            factory = { view },
            modifier =
                Modifier.fillMaxWidth().height(300.dp).semantics {
                    contentDescription = "Video preview of $name"
                },
        )
        error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
    }
}
