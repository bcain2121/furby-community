package app.furby.android

import androidx.compose.runtime.*
import java.awt.Desktop
import java.awt.FileDialog
import java.awt.Frame
import java.io.File
import java.nio.file.Files
import java.nio.file.attribute.PosixFilePermissions
import java.text.SimpleDateFormat
import java.util.Locale

private fun chooseFile(
    mode: Int,
    name: String? = null,
    images: Boolean = false,
    result: (PlatformUri?) -> Unit,
) {
    val dialog =
        FileDialog(
            null as Frame?,
            if (mode == FileDialog.SAVE) "Save from Furby" else "Choose a file",
            mode,
        )
    if (name != null) dialog.file = name
    if (images)
        dialog.filenameFilter =
            java.io.FilenameFilter { _, value ->
                value.substringAfterLast('.').lowercase() in
                    setOf("jpg", "jpeg", "png", "gif", "webp", "bmp", "heic", "heif", "tif", "tiff")
            }
    try {
        dialog.isVisible = true
        result(dialog.file?.let { PlatformUri.fromFile(File(dialog.directory, it)) })
    } finally {
        dialog.dispose()
    }
}

@Composable
internal fun rememberDocumentPicker(result: (PlatformUri?) -> Unit): DocumentPicker {
    val callback by rememberUpdatedState(result)
    return remember {
        object : DocumentPicker {
            override fun launch(mimeTypes: Array<String>) {
                chooseFile(FileDialog.LOAD, result = { callback(it) })
            }
        }
    }
}

@Composable
internal fun rememberPhotoPicker(result: (PlatformUri?) -> Unit): PhotoPicker {
    val callback by rememberUpdatedState(result)
    return remember {
        object : PhotoPicker {
            override fun launch() {
                chooseFile(FileDialog.LOAD, images = true, result = { callback(it) })
            }
        }
    }
}

@Composable
internal fun rememberSavePicker(mime: String, result: (PlatformUri?) -> Unit): SavePicker {
    val callback by rememberUpdatedState(result)
    return remember {
        object : SavePicker {
            override fun launch(name: String) {
                chooseFile(FileDialog.SAVE, name, result = { callback(it) })
            }
        }
    }
}

internal fun selectedFile(context: PlatformContext, uri: PlatformUri): SelectedFile {
    val file = uri.file()
    require(file.isFile && Files.isReadable(file.toPath())) { "The selected file cannot be read" }
    val probed = (Files.probeContentType(file.toPath()) ?: "application/octet-stream").lowercase()
    val ext = file.name.substringAfterLast('.', "").lowercase()
    if (probed in setOf("image/heic", "image/heif") || ext in setOf("heic", "heif")) {
        val base = file.nameWithoutExtension.ifBlank { "photo" }
        return SelectedFile(base + ".png", "image/png") {
            val temp = Files.createTempFile(context.cacheDir.toPath(), "upload-heic-", ".png").toFile()
            try {
                check(
                    DesktopNative.library.furby_image_thumbnail(
                        file.absolutePath,
                        temp.absolutePath,
                        2048,
                    ) == 0
                ) {
                    "This HEIC photo could not be converted for upload"
                }
                java.io.ByteArrayInputStream(temp.readBytes())
            } finally {
                temp.delete()
            }
        }
    }
    return SelectedFile(file.name, probed) { file.inputStream() }
}

internal fun artifactShareUri(context: PlatformContext, file: File, name: String) =
    PlatformUri.fromFile(file)

fun PlatformContext.shareFile(uri: PlatformUri, name: String, mime: String) {
    val directory = privateDirectory(File(cacheDir, "shared-exports"))
    val output =
        File(
            directory,
            name.replace(Regex("[/\\\\\\p{Cc}]"), "_").take(128).ifBlank { "Furby file" },
        )
    uri.file().copyTo(output, overwrite = true)
    privateClientFile(output)
    DesktopNative.library.furby_share_file(output.absolutePath)
}

internal fun privateClientFile(file: File) {
    Files.setPosixFilePermissions(file.toPath(), PosixFilePermissions.fromString("rw-------"))
}

internal fun local24Hour(context: PlatformContext) =
    (java.text.DateFormat.getTimeInstance(java.text.DateFormat.SHORT, Locale.getDefault())
            as? SimpleDateFormat)
        ?.toPattern()
        ?.contains('H') ?: false

internal fun readableHtml(html: String): String {
    val result = StringBuilder()
    javax.swing.text.html.parser
        .ParserDelegator()
        .parse(
            java.io.StringReader(html.replace("\n", "<br>")),
            object : javax.swing.text.html.HTMLEditorKit.ParserCallback() {
                override fun handleText(data: CharArray, pos: Int) {
                    result.append(data)
                }

                override fun handleSimpleTag(
                    tag: javax.swing.text.html.HTML.Tag,
                    a: javax.swing.text.MutableAttributeSet,
                    pos: Int,
                ) {
                    if (tag == javax.swing.text.html.HTML.Tag.BR) result.append('\n')
                }

                override fun handleEndTag(tag: javax.swing.text.html.HTML.Tag, pos: Int) {
                    if (
                        tag in
                            listOf(
                                javax.swing.text.html.HTML.Tag.P,
                                javax.swing.text.html.HTML.Tag.DIV,
                            )
                    )
                        result.append('\n')
                }
            },
            true,
        )
    return result.toString().trim()
}

@Composable
internal fun rememberMicrophonePermission(onDenied: () -> Unit = {}): MicrophonePermission {
    var permitted by remember {
        mutableStateOf(DesktopNative.library.furby_microphone_status() == 1)
    }
    var asked by remember { mutableStateOf(false) }
    val denied by rememberUpdatedState(onDenied)
    val context = LocalPlatformContext.current
    LaunchedEffect(Unit) {
        while (true) {
            val status = DesktopNative.library.furby_microphone_status()
            permitted = status == 1
            if (asked && status < 0) {
                denied()
                asked = false
            }
            kotlinx.coroutines.delay(700)
        }
    }
    return object : MicrophonePermission {
        override val granted
            get() = permitted

        override val requested
            get() = asked

        override fun request() {
            asked = true
            DesktopNative.library.furby_microphone_authorize()
        }

        override fun openSettings() {
            context.openUrl(
                "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"
            )
        }
    }
}

@Composable internal fun platformLocale() = Locale.getDefault()
