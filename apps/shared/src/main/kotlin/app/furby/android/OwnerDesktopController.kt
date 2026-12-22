package app.furby.android

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

internal interface OwnerDesktopPort {
    suspend fun send(request: OwnerDesktopRequest): OwnerDesktopReply
    suspend fun open(onExit: (String) -> Unit): String
    fun closeViewer()
}

internal enum class DesktopAccess {
    Off, Checking, Idle, Opening, Active, Detached, Closing, Parked, Releasing, ReceiptUnknown, Unavailable
}

/** Main dispatcher only. A viewer exit is never a release of the workstation. */
internal class OwnerDesktopController(private val scope: CoroutineScope) {
    var access by mutableStateOf(DesktopAccess.Off)
        private set
    private var port: OwnerDesktopPort? = null
    private var owner: String? = null
    private var session: String? = null
    private var release: OwnerDesktopRequest? = null
    private var operation: Job? = null
    private var epoch = 0L
    private var surface: Any? = null

    fun detach(forget: Boolean = false) {
        ++epoch
        operation?.cancel()
        operation = null
        val old = port
        port = null
        access = DesktopAccess.Off
        if (forget) {
            session = null
            owner = null
            release = null
        }
        if (surface != null) old?.closeViewer()
    }

    fun bind(next: OwnerDesktopPort?, pairing: String?) {
        detach(forget = pairing != owner)
        if (next == null || pairing == null) return
        owner = pairing
        port = next
        if (surface == null) checkStatus() else access = DesktopAccess.Closing
    }

    private fun perform(state: DesktopAccess, block: suspend OwnerDesktopPort.(Long) -> Unit) {
        val bound = port ?: return
        val ticket = ++epoch
        operation?.cancel()
        access = state
        operation = scope.launch(start = CoroutineStart.LAZY) {
            try {
                bound.block(ticket)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                if (ticket != epoch) return@launch
                access = if (release != null) DesktopAccess.ReceiptUnknown else DesktopAccess.Unavailable
                if (surface != null) bound.closeViewer()
            }
        }
        // Start after assignment: a synchronous exit may replace this job.
        operation?.start()
    }

    fun open() {
        if (surface != null || access !in setOf(DesktopAccess.Idle, DesktopAccess.Parked, DesktopAccess.Unavailable)) return
        perform(DesktopAccess.Opening) { ticket ->
            val local = Any()
            // Native open can report closure synchronously, before returning its session ID.
            var earlyExit: String? = null
            var returned = false
            val id = try {
                open { ended ->
                    scope.launch {
                        if (!returned) earlyExit = ended else exited(local, ended)
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                if (epoch == ticket) recover(ticket, uncertain = true)
                return@perform
            }
            returned = true
            if (ticket != epoch) return@perform
            surface = local
            session = id
            if (earlyExit != null) {
                exited(local, id)
                return@perform
            }
            while (ticket == epoch) {
                delay(if (access == DesktopAccess.Opening) 600 else 4_000)
                val reply = send(OwnerDesktopRequest.status(id))
                if (ticket != epoch) return@perform
                when (reply.state) {
                    OwnerDesktopState.Ready -> Unit
                    OwnerDesktopState.Connected -> access = DesktopAccess.Active
                    else -> {
                        access = DesktopAccess.Closing
                        closeViewer()
                        return@perform
                    }
                }
            }
        }
    }

    private fun exited(local: Any, id: String) {
        if (surface !== local) return
        surface = null
        if (port == null) return
        if (session == id) closeSession(id) else {
            access = DesktopAccess.Off
            checkStatus()
        }
    }

    fun close() {
        val id = session ?: return
        if (surface != null) {
            ++epoch
            operation?.cancel()
            access = DesktopAccess.Closing
            port?.closeViewer() // Wait for this exact surface's teardown callback.
        } else if (access == DesktopAccess.Detached) closeSession(id)
    }

    private fun closeSession(id: String) = perform(DesktopAccess.Closing) { ticket ->
        applyReply(ticket, send(OwnerDesktopRequest.close(id)))
    }

    fun checkStatus() {
        if (surface != null || access in setOf(DesktopAccess.Opening, DesktopAccess.Releasing, DesktopAccess.Checking)) return
        perform(DesktopAccess.Checking) { ticket -> recover(ticket, uncertain = false) }
    }

    private suspend fun OwnerDesktopPort.recover(ticket: Long, uncertain: Boolean) {
        val pending = release
        val reply = try {
            send(pending?.receipt() ?: OwnerDesktopRequest.current())
        } catch (e: DesktopSessionUnavailable) {
            if (ticket != epoch) return
            // Current can also refuse another device's session. Never infer a release from 409.
            if (e.status != 409 || pending != null || uncertain || session != null) throw e
            access = DesktopAccess.Idle
            return
        }
        applyReply(ticket, reply)
    }

    private suspend fun OwnerDesktopPort.applyReply(ticket: Long, first: OwnerDesktopReply) {
        var reply = first
        for (attempt in 0..5) {
            if (ticket != epoch) return
            session = reply.sessionId
            when (reply.state) {
                OwnerDesktopState.Closing -> {
                    access = DesktopAccess.Closing
                    if (attempt == 5) break
                    delay(400)
                    reply = send(OwnerDesktopRequest.status(reply.sessionId))
                    continue
                }
                OwnerDesktopState.Ready, OwnerDesktopState.Connected -> access = DesktopAccess.Detached
                OwnerDesktopState.Parked -> access = DesktopAccess.Parked
                OwnerDesktopState.Resumed -> {
                    release = null
                    session = null
                    access = DesktopAccess.Idle
                }
            }
            return
        }
        access = DesktopAccess.Unavailable
    }

    fun resume() {
        val id = session ?: return
        if (access != DesktopAccess.Parked || surface != null || release != null) return
        perform(DesktopAccess.Releasing) { ticket ->
            val request = OwnerDesktopRequest.resume(id)
            release = request
            val reply = try {
                send(request)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (ticket != epoch) return@perform
                if (e is DesktopSessionUnavailable && e.status == 409) {
                    // Explicit refusal, not a lost response. Rediscover before offering another action.
                    release = null
                    recover(ticket, uncertain = true)
                    return@perform
                }
                send(request.receipt())
            }
            applyReply(ticket, reply)
        }
    }
}
