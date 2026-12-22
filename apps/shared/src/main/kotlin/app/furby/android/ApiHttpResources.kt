package app.furby.android

import java.util.concurrent.TimeUnit
import okhttp3.Dispatcher
import okhttp3.OkHttpClient

/** Process resources only. Credentials and stream ownership always belong to each API instance. */
internal object ApiHttpResources {
    val client: OkHttpClient =
        OkHttpClient.Builder()
            // Two long-lived event channels still leave capacity for ordinary foreground requests.
            .dispatcher(Dispatcher().apply { maxRequestsPerHost = 8 })
            .connectTimeout(10, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .followRedirects(false)
            .followSslRedirects(false)
            .addInterceptor { chain ->
                chain.proceed(
                    if (BuildConfig.DEBUG)
                        chain
                            .request()
                            .newBuilder()
                            .header("X-Furby-Client-Mode", "fixture-v1")
                            .build()
                    else chain.request()
                )
            }
            .build()

    // Dedicated longer write/read window for multi-MB voice/file transfers over cellular + Tailscale,
    // sharing the same connection pool, TLS session cache, and dispatcher as [client].
    val transferClient: OkHttpClient =
        client
            .newBuilder()
            .writeTimeout(120, TimeUnit.SECONDS)
            .readTimeout(120, TimeUnit.SECONDS)
            .callTimeout(180, TimeUnit.SECONDS)
            .build()
}
