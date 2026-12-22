package app.furby.android

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

/**
 * Playable inline Media Card for generated or attached Images, Movies (Video), and Audio on both
 * Android and macOS, falling back cleanly to the saved-file card for documents or offline tests.
 */
@Composable
internal fun InlineMediaCard(
    file: ArtifactRecord,
    authorName: String,
    artifacts: ArtifactController?,
    open: (String) -> Unit,
    caption: String? = null,
) {
    val kind = artifactViewKind(file)
    val isImage = kind == ArtifactViewKind.Image || file.mime.lowercase().startsWith("image/")
    val isVideo = kind == ArtifactViewKind.Video
    val isAudio = kind == ArtifactViewKind.Audio

    if (!file.available || artifacts == null || (!isImage && !isVideo && !isAudio)) {
        SoftCard(onClick = { open(file.id) }) {
            Text(
                file.name,
                style = MaterialTheme.typography.titleSmall,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                "$authorName · Version ${file.revision} · ${fileSize(file.bytes)}",
                color = Stone,
                style = MaterialTheme.typography.bodySmall,
            )
            if (file.latestRevision > file.revision)
                Text(
                    "A newer version exists. This opens the original.",
                    color = Stone,
                    style = MaterialTheme.typography.bodySmall,
                )
            Text(
                if (file.available) "Open saved file →" else "Original unavailable · view details",
                color = Apricot,
                style = MaterialTheme.typography.labelMedium,
            )
        }
        return
    }

    val badge =
        when {
            isVideo -> "Video"
            isAudio -> "Audio"
            else -> "Image"
        }
    val meta = "$authorName · Version ${file.revision} · ${fileSize(file.bytes)}"

    var playerRequested by remember(file.id) { mutableStateOf(false) }
    var autoPlayPending by remember(file.id) { mutableStateOf(false) }

    SideEffect { artifacts.rememberInlineRecord(file) }
    if (isImage) {
        LaunchedEffect(file.id) { artifacts.ensureInlineImage(file) }
    }
    LaunchedEffect(file.id, playerRequested) {
        if (playerRequested && (isVideo || isAudio)) {
            artifacts.ensureInlineFile(file)
        }
    }

    val bitmap = artifacts.inlineImages[file.id]
    val localFile = artifacts.inlineFiles[file.id]
    val loading = artifacts.inlineLoading[file.id] == true
    val inlineError = artifacts.inlineErrors[file.id]

    FurbyCardShell(
        badge = badge,
        title = file.name,
        subtitle = meta,
        cardKey = "media:" + file.id,
    ) {
        if (!caption.isNullOrBlank()) {
            Text(caption, style = MaterialTheme.typography.bodyMedium, color = Ivory)
        }

        when {
            isImage -> {
                Box(
                    Modifier.fillMaxWidth()
                        .heightIn(min = 140.dp, max = 320.dp)
                        .clip(RoundedCornerShape(14.dp))
                        .background(Charcoal)
                        .clickable { open(file.id) },
                    contentAlignment = Alignment.Center,
                ) {
                    if (bitmap != null) {
                        Image(
                            bitmap.asImageBitmap(),
                            contentDescription = file.name,
                            modifier = Modifier.fillMaxWidth().heightIn(max = 320.dp),
                            contentScale = ContentScale.Fit,
                        )
                    } else if (loading) {
                        Column(
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                            modifier = Modifier.padding(24.dp),
                        ) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(28.dp),
                                color = Apricot,
                                strokeWidth = 2.5.dp,
                            )
                            Text(
                                "Loading image preview…",
                                style = MaterialTheme.typography.bodySmall,
                                color = Stone,
                            )
                        }
                    } else {
                        Text(
                            inlineError ?: "Tap to open image",
                            style = MaterialTheme.typography.bodySmall,
                            color = Stone,
                            modifier = Modifier.padding(24.dp),
                        )
                    }
                }
            }
            isVideo -> {
                if (playerRequested && localFile != null) {
                    Box(
                        Modifier.fillMaxWidth()
                            .clip(RoundedCornerShape(14.dp))
                            .background(Color.Black)
                    ) {
                        ArtifactVideoPreview(
                            localFile,
                            file.name,
                            autoPlay = autoPlayPending,
                            onAutoPlay = { autoPlayPending = false },
                        )
                    }
                } else {
                    Box(
                        Modifier.fillMaxWidth()
                            .height(200.dp)
                            .clip(RoundedCornerShape(14.dp))
                            .background(Color(0xFF101010))
                            .clickable(enabled = !loading) {
                                autoPlayPending = true
                                playerRequested = true
                            },
                        contentAlignment = Alignment.Center,
                    ) {
                        if (loading) {
                            Column(
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                CircularProgressIndicator(
                                    modifier = Modifier.size(32.dp),
                                    color = Apricot,
                                    strokeWidth = 3.dp,
                                )
                                Text(
                                    "Preparing video…",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = Stone,
                                )
                            }
                        } else {
                            Column(
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Box(
                                    Modifier.size(56.dp).background(Apricot, CircleShape),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Text(
                                        "▶",
                                        color = Charcoal,
                                        style = MaterialTheme.typography.titleMedium,
                                        fontWeight = FontWeight.Bold,
                                    )
                                }
                                Text(
                                    "Play video inline",
                                    style = MaterialTheme.typography.labelLarge,
                                    color = Ivory,
                                )
                            }
                        }
                    }
                    inlineError?.let {
                        Text(it, color = WarmError, style = MaterialTheme.typography.bodySmall)
                    }
                }
            }
            isAudio -> {
                if (playerRequested && localFile != null) {
                    ArtifactAudioPreview(
                        localFile,
                        file.name,
                        autoPlay = autoPlayPending,
                        onAutoPlay = { autoPlayPending = false },
                    )
                } else {
                    Row(
                        Modifier.fillMaxWidth()
                            .clip(RoundedCornerShape(14.dp))
                            .background(Charcoal)
                            .clickable(enabled = !loading) {
                                autoPlayPending = true
                                playerRequested = true
                            }
                            .padding(horizontal = 14.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Box(
                            Modifier.size(42.dp).background(Apricot, CircleShape),
                            contentAlignment = Alignment.Center,
                        ) {
                            if (loading) {
                                CircularProgressIndicator(
                                    modifier = Modifier.size(20.dp),
                                    color = Charcoal,
                                    strokeWidth = 2.dp,
                                )
                            } else {
                                Text(
                                    "▶",
                                    color = Charcoal,
                                    style = MaterialTheme.typography.titleSmall,
                                    fontWeight = FontWeight.Bold,
                                )
                            }
                        }
                        Column(Modifier.weight(1f)) {
                            Text(
                                if (loading) "Loading audio…" else "Play audio inline",
                                style = MaterialTheme.typography.labelLarge,
                                color = Ivory,
                            )
                            Text(
                                fileSize(file.bytes) + " · " + file.mime,
                                style = MaterialTheme.typography.bodySmall,
                                color = Stone,
                            )
                        }
                    }
                    inlineError?.let {
                        Text(it, color = WarmError, style = MaterialTheme.typography.bodySmall)
                    }
                }
            }
        }

        if (file.latestRevision > file.revision) {
            Text(
                "A newer version exists. This opens the original.",
                color = Stone,
                style = MaterialTheme.typography.bodySmall,
            )
        }

        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TextButton(
                onClick = { open(file.id) },
                contentPadding = PaddingValues(horizontal = 6.dp, vertical = 2.dp),
            ) {
                Text(
                    "Open saved file →",
                    color = Apricot,
                    style = MaterialTheme.typography.labelMedium,
                )
            }
        }
    }
}
