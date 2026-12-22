package app.furby.android

/** Main-thread gate for history GETs only. The event stream and its cursor are never batched. */
internal class LiveHistoryReads {
    class Read(val thread: String, val connection: Int, val live: Boolean)

    private var active: Read? = null
    private var again = false

    fun begin(thread: String, connection: Int, live: Boolean): Read {
        again = false
        return Read(thread, connection, live).also { active = it }
    }

    // Only run/task hints can join. Navigation, deletion, revocation and reconnect always
    // supersede the request. A hint must never replace an explicit earlier page in flight.
    fun joinHint(thread: String, connection: Int): Boolean {
        val read = active ?: return false
        if (!current(read, thread, connection)) return false
        if (read.live) again = true
        return true
    }

    fun current(read: Read, thread: String?, connection: Int) =
        active === read && read.thread == thread && read.connection == connection

    fun finish(read: Read, thread: String?, connection: Int): Boolean {
        if (active !== read) return false
        val refresh = current(read, thread, connection) && again
        invalidate()
        return refresh
    }

    fun invalidate() {
        active = null
        again = false
    }
}
