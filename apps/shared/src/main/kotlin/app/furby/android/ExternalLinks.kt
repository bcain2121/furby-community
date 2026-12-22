package app.furby.android

import androidx.compose.runtime.staticCompositionLocalOf
import java.net.URI

internal val LocalExternalLinkHandler = staticCompositionLocalOf<((String) -> Unit)?> { null }

internal fun isGmailExternalLink(url: String): Boolean =
    runCatching {
        val uri = URI(url.trim())
        val scheme = uri.scheme?.lowercase() ?: return false
        if (scheme == "mailto") return true
        if (scheme !in setOf("https", "http")) return false
        val host = uri.host?.lowercase() ?: return false
        host == "mail.google.com" ||
            host.endsWith(".mail.google.com") ||
            host == "gmail.app.goo.gl" ||
            host == "gmail.com" ||
            host == "www.gmail.com"
    }
        .getOrDefault(false)
