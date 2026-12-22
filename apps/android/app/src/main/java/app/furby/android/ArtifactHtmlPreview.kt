package app.furby.android

import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import java.io.ByteArrayInputStream

/**
 * A document surface, without JavaScript, credentials, local-file access or remote subresources.
 */
internal fun readOnlyArtifactWebView(
    context: android.content.Context,
    onLoaded: (() -> Unit)? = null,
) =
    WebView(context).apply {
        settings.javaScriptEnabled = false
        settings.domStorageEnabled = false
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        settings.blockNetworkLoads = true
        settings.blockNetworkImage = true
        settings.setSupportMultipleWindows(false)
        settings.builtInZoomControls = true
        settings.displayZoomControls = false
        webViewClient =
            object : WebViewClient() {
                override fun onPageFinished(view: WebView, url: String) {
                    onLoaded?.invoke()
                }

                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) =
                    true

                override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest) =
                    WebResourceResponse("text/plain", "UTF-8", ByteArrayInputStream(ByteArray(0)))
            }
    }

@Composable
internal fun ArtifactHtmlPreview(html: String) {
    val context = LocalContext.current
    val view = remember { readOnlyArtifactWebView(context) }
    DisposableEffect(view) {
        onDispose {
            view.stopLoading()
            view.destroy()
        }
    }
    LaunchedEffect(html) {
        view.loadDataWithBaseURL(
            "https://furby-artifact.invalid/",
            html,
            "text/html",
            "UTF-8",
            null,
        )
    }
    AndroidView(factory = { view }, modifier = Modifier.fillMaxWidth().height(600.dp))
}
