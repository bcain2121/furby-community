package app.furby.android

/** Small bounded cache shared by phone and desktop; platform images stay in memory only. */
internal open class MemoryCache<K, V>(private val maximum: Int) {
    private val entries = LinkedHashMap<K, V>(16, .75f, true)
    private var size = 0

    open fun sizeOf(key: K, value: V) = 1

    @Synchronized fun get(key: K): V? = entries[key]

    @Synchronized
    fun put(key: K, value: V) {
        entries.put(key, value)?.let { size -= sizeOf(key, it) }
        size += sizeOf(key, value)
        val iterator = entries.entries.iterator()
        while (size > maximum && iterator.hasNext()) {
            val entry = iterator.next()
            size -= sizeOf(entry.key, entry.value)
            iterator.remove()
        }
    }

    @Synchronized
    fun evictAll() {
        entries.clear()
        size = 0
    }
}

internal fun parseArgb(value: String): Int {
    require(value.startsWith('#') && value.length in setOf(7, 9))
    return (if (value.length == 7) "ff" + value.drop(1) else value.drop(1)).toLong(16).toInt()
}

internal interface DocumentPicker {
    fun launch(mimeTypes: Array<String>)
}

internal interface PhotoPicker {
    fun launch()
}

internal interface SavePicker {
    fun launch(name: String)
}

internal data class SelectedFile(
    val name: String,
    val mime: String,
    val open: () -> java.io.InputStream?,
)

internal interface MicrophonePermission {
    val granted: Boolean
    val requested: Boolean

    fun request()

    fun openSettings()
}
