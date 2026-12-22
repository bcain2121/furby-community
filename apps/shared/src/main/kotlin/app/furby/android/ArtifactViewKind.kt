package app.furby.android

enum class ArtifactViewKind {
    Text,
    Markdown,
    Html,
    Image,
    Pdf,
    Audio,
    Video,
    Office,
    Unsupported,
}

fun artifactViewKind(file: ArtifactRecord): ArtifactViewKind {
    val mime = file.mime.lowercase()
    val extension = file.name.substringAfterLast('.', "").lowercase()
    return when {
        mime == "text/html" || extension in setOf("html", "htm") -> ArtifactViewKind.Html
        mime == "text/markdown" || extension in setOf("md", "markdown") -> ArtifactViewKind.Markdown
        mime.startsWith("audio/") || mime == "application/ogg" -> ArtifactViewKind.Audio
        mime.startsWith("video/") -> ArtifactViewKind.Video
        extension in setOf("docx", "odt") -> ArtifactViewKind.Office
        file.preview == "image" -> ArtifactViewKind.Image
        file.preview == "pdf" -> ArtifactViewKind.Pdf
        file.preview == "text" -> ArtifactViewKind.Text
        else -> ArtifactViewKind.Unsupported
    }
}

/** Keep a known suffix for native decoders; display names never become cache paths. */
internal fun artifactCacheFileName(file: ArtifactRecord): String {
    val media = artifactViewKind(file) in setOf(ArtifactViewKind.Audio, ArtifactViewKind.Video)
    val extension = file.name.substringAfterLast('.', "").lowercase()
    val known =
        setOf(
            "mp4",
            "m4v",
            "mov",
            "webm",
            "mkv",
            "mp3",
            "m4a",
            "aac",
            "wav",
            "aif",
            "aiff",
            "ogg",
            "oga",
            "flac",
        )
    val fallback =
        when (file.mime.lowercase()) {
            "video/mp4" -> "mp4"
            "video/x-m4v" -> "m4v"
            "video/quicktime" -> "mov"
            "video/webm",
            "audio/webm" -> "webm"
            "video/x-matroska" -> "mkv"
            "audio/mpeg" -> "mp3"
            "audio/mp4",
            "audio/x-m4a" -> "m4a"
            "audio/aac" -> "aac"
            "audio/wav",
            "audio/x-wav" -> "wav"
            "audio/aiff",
            "audio/x-aiff" -> "aiff"
            "audio/ogg",
            "application/ogg" -> "ogg"
            "audio/flac" -> "flac"
            else -> ""
        }
    val suffix = if (media) (if (extension in known) extension else fallback) else ""
    return file.id + ".content" + if (suffix.isEmpty()) "" else ".$suffix"
}
