package app.furby.android

import android.app.Application
import android.app.Service
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.os.Binder
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.Parcel
import android.os.Process
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

private const val SESSION_DESCRIPTOR = "app.furby.android.debug.IDesktopViewerSession"
private const val CALLBACK_DESCRIPTOR = "app.furby.android.debug.IDesktopViewerCallback"
private const val TRANSACT_OPEN = IBinder.FIRST_CALL_TRANSACTION + 0
private const val TRANSACT_CLOSE = IBinder.FIRST_CALL_TRANSACTION + 1
private const val TRANSACT_ON_CLOSED = IBinder.FIRST_CALL_TRANSACTION + 0
private const val TRANSACT_ON_DONE = IBinder.FIRST_CALL_TRANSACTION + 1

/**
 * Debug-only non-exported bound service running in dedicated `:desk` process.
 *
 * - Irreversible one-shot-per-process latch (`processConsumed`): once ANY session is accepted,
 *   this `:desk` process NEVER accepts a second session—even during the 150ms exit window.
 * - Receives one-use `origin + cookie` strictly over UID-checked Binder Parcel (never Intent
 *   extras, files, or logs), initializes `:desk` WebView suffix before touching `CookieManager`,
 *   returns only the non-secret opaque `claimId` so visible main process can launch the fixed
 *   internal `DesktopViewerActivity` cleanly on Android 14+.
 * - Tears down on `TRANSACT_CLOSE`, `onUnbind`, `onDestroy`, or main-process `DeathRecipient`.
 */
internal class DesktopViewerSessionService : Service() {
    private data class ActiveMeta(val sessionId: String, val generation: Long)

    private val mainHandler = Handler(Looper.getMainLooper())
    private val processConsumed = AtomicBoolean(false)
    private val activeMeta = AtomicReference<ActiveMeta?>(null)
    private val hostCallbackRef = AtomicReference<IBinder?>(null)
    private val hostDeathRecipient =
        IBinder.DeathRecipient {
            val meta = activeMeta.get()
            DesktopViewerProcessBridge.requestHostClose(meta?.sessionId, meta?.generation)
            scheduleProcessExitIfIdle()
        }

    private val binder =
        object : Binder() {
            override fun onTransact(
                code: Int,
                data: Parcel,
                reply: Parcel?,
                flags: Int,
            ): Boolean {
                // Reject any caller outside our own app UID.
                if (getCallingUid() != Process.myUid()) return false
                when (code) {
                    TRANSACT_OPEN -> {
                        data.enforceInterface(SESSION_DESCRIPTOR)
                        val sessionId = data.readString().orEmpty()
                        val generation = data.readLong()
                        val origin = data.readString().orEmpty()
                        val cookie = data.readString().orEmpty()
                        val callback = data.readStrongBinder()
                        if (data.dataAvail() != 4) return false
                        val ownerOnly = when (data.readInt()) {
                            0 -> false
                            1 -> true
                            else -> return false
                        }
                        val claimId = handleOpen(sessionId, generation, origin, cookie, callback, ownerOnly)
                        reply?.writeNoException()
                        if (claimId != null) {
                            reply?.writeInt(DesktopViewerPolicy.OPEN_REPLY_ACCEPTED_MAGIC)
                            reply?.writeString(claimId)
                        } else {
                            reply?.writeInt(DesktopViewerPolicy.OPEN_REPLY_REFUSED_MAGIC)
                        }
                        return true
                    }
                    TRANSACT_CLOSE -> {
                        data.enforceInterface(SESSION_DESCRIPTOR)
                        val sessionId = data.readString().orEmpty()
                        val generation = data.readLong()
                        val meta = activeMeta.get()
                        if (meta != null && meta.sessionId == sessionId && meta.generation == generation) {
                            DesktopViewerProcessBridge.requestHostClose(sessionId, generation)
                        }
                        reply?.writeNoException()
                        return true
                    }
                }
                return super.onTransact(code, data, reply, flags)
            }
        }

    override fun onBind(intent: Intent): IBinder = binder

    override fun onUnbind(intent: Intent): Boolean {
        val meta = activeMeta.get()
        DesktopViewerProcessBridge.requestHostClose(meta?.sessionId, meta?.generation)
        return false
    }

    override fun onDestroy() {
        val meta = activeMeta.get()
        DesktopViewerProcessBridge.requestHostClose(meta?.sessionId, meta?.generation)
        unlinkHostCallback()
        super.onDestroy()
        if (Application.getProcessName().endsWith(":desk")) {
            Process.killProcess(Process.myPid())
        }
    }

    /**
     * Installs at most one session for the lifetime of this `:desk` process.
     * Returns non-secret opaque `claimId` on install, or null on definitive refusal before install.
     */
    private fun handleOpen(
        sessionId: String,
        generation: Long,
        origin: String,
        cookie: String,
        callback: IBinder?,
        ownerOnly: Boolean,
    ): String? {
        if (
            !desktopUuidV4(sessionId) ||
                generation <= 0L ||
                callback == null ||
                !DesktopViewerPolicy.isValidOrigin(origin) ||
                !DesktopViewerPolicy.isValidCookie(cookie)
        ) {
            return null
        }
        // Prevent any second acceptance in this :desk process, including during 150ms recycling.
        if (!processConsumed.compareAndSet(false, true)) return null
        val meta = ActiveMeta(sessionId, generation)
        if (!activeMeta.compareAndSet(null, meta)) return null
        try {
            DesktopDeskWebViewIsolation.ensureInitialized()
        } catch (_: Throwable) {
            activeMeta.compareAndSet(meta, null)
            scheduleProcessExitIfIdle()
            return null
        }
        hostCallbackRef.set(callback)
        try {
            callback.linkToDeath(hostDeathRecipient, 0)
        } catch (_: Throwable) {
            unlinkHostCallback()
            activeMeta.compareAndSet(meta, null)
            scheduleProcessExitIfIdle()
            return null
        }
        val claimId = UUID.randomUUID().toString()
        val installed =
            DesktopViewerProcessBridge.install(
                sessionId = sessionId,
                claimId = claimId,
                generation = generation,
                origin = origin,
                cookie = cookie,
                onDoneSignal = if (ownerOnly) null else ({ notifyDone(meta) }),
                onTeardownComplete = { notifyClosedAndExit(meta) },
            )
        if (!installed) {
            unlinkHostCallback()
            activeMeta.compareAndSet(meta, null)
            scheduleProcessExitIfIdle()
            return null
        }
        return claimId
    }

    private fun notifyDone(meta: ActiveMeta) {
        if (activeMeta.get() != meta) return
        val cb = hostCallbackRef.get() ?: return
        val data = Parcel.obtain()
        try {
            data.writeInterfaceToken(CALLBACK_DESCRIPTOR)
            data.writeString(meta.sessionId)
            data.writeLong(meta.generation)
            cb.transact(TRANSACT_ON_DONE, data, null, IBinder.FLAG_ONEWAY)
        } catch (_: Throwable) {
        } finally {
            data.recycle()
        }
    }

    private fun notifyClosedAndExit(meta: ActiveMeta) {
        val cb = unlinkHostCallback()
        activeMeta.compareAndSet(meta, null)
        if (cb != null) {
            val data = Parcel.obtain()
            try {
                data.writeInterfaceToken(CALLBACK_DESCRIPTOR)
                data.writeString(meta.sessionId)
                data.writeLong(meta.generation)
                cb.transact(TRANSACT_ON_CLOSED, data, null, IBinder.FLAG_ONEWAY)
            } catch (_: Throwable) {
            } finally {
                data.recycle()
            }
        }
        scheduleProcessExitIfIdle()
    }

    private fun scheduleProcessExitIfIdle() {
        // Allow oneway Binder delivery before recycling `:desk` so the next session boots fresh.
        mainHandler.postDelayed(
            {
                if (activeMeta.get() == null && Application.getProcessName().endsWith(":desk")) {
                    Process.killProcess(Process.myPid())
                }
            },
            150,
        )
    }

    private fun unlinkHostCallback(): IBinder? {
        val cb = hostCallbackRef.getAndSet(null)
        if (cb != null) runCatching { cb.unlinkToDeath(hostDeathRecipient, 0) }
        return cb
    }
}

/**
 * Main-process debug-only [DesktopViewerSurface] adapter.
 *
 * - Default disabled (`enabled = { false }`).
 * - Fixed internal `:desk` service + fixed internal `DesktopViewerActivity` launched from main
 *   process (permitted on Android 14+ from visible dev main; no arbitrary component injection).
 * - All Binder `transact` calls run on a dedicated single-thread IPC executor (never blocking UI).
 * - Driven by [DesktopSurfaceStateMachine]: zero premature CLOSED on uncertain IPC/disconnects;
 *   rechecks attempt + generation at actual main-thread Done delivery time.
 */
internal class AndroidDebugDesktopSurface(
    context: Context,
    private val onDoneRequested: () -> Unit = {},
    private val enabled: () -> Boolean = { false },
) : DesktopViewerSurface {
    private val appContext = context.applicationContext
    private val mainHandler = Handler(Looper.getMainLooper())
    private val ipcExecutor =
        Executors.newSingleThreadExecutor { r ->
            Thread(r, "furby-desk-ipc").apply { isDaemon = true }
        }
    private val stateMachine = DesktopSurfaceStateMachine()
    private val bindLock = Any()
    private var activeHandle: BoundHandle? = null

    private inner class BoundHandle(
        val attempt: DesktopSurfaceStateMachine.Attempt,
        val origin: String,
        initialCookie: String,
        /** The Done for this open only (the shared host's exact session). */
        val done: (() -> Unit)?,
    ) {
        val cookieSlot = AtomicReference<String?>(initialCookie)
        var serviceBinder: IBinder? = null
        var bound = false

        val deathRecipient =
            IBinder.DeathRecipient {
                applyAction(this, stateMachine.onProcessDied(attempt))
            }

        val callbackBinder =
            object : Binder() {
                override fun onTransact(
                    code: Int,
                    data: Parcel,
                    reply: Parcel?,
                    flags: Int,
                ): Boolean {
                    if (getCallingUid() != Process.myUid()) return false
                    when (code) {
                        TRANSACT_ON_CLOSED -> {
                            data.enforceInterface(CALLBACK_DESCRIPTOR)
                            val id = data.readString().orEmpty()
                            val gen = data.readLong()
                            applyAction(this@BoundHandle, stateMachine.onTeardownConfirmed(id, gen))
                            return true
                        }
                        TRANSACT_ON_DONE -> {
                            data.enforceInterface(CALLBACK_DESCRIPTOR)
                            val id = data.readString().orEmpty()
                            val gen = data.readLong()
                            if (stateMachine.shouldQueueDone(attempt, id, gen)) {
                                mainHandler.post {
                                    // Recheck live session + generation at actual main-thread execution time!
                                    if (stateMachine.shouldDeliverDoneOnMain(attempt, id, gen)) {
                                        runCatching { done?.invoke() }
                                    }
                                }
                            }
                            return true
                        }
                    }
                    return super.onTransact(code, data, reply, flags)
                }
            }

        val connection: ServiceConnection =
            object : ServiceConnection {
                override fun onServiceConnected(name: ComponentName, service: IBinder) {
                    val rawCookie = cookieSlot.getAndSet(null)
                    if (rawCookie == null) {
                        // Already closed before open was attempted, or duplicate callback.
                        applyAction(this@BoundHandle, stateMachine.onPreOpenFailed(attempt))
                        return
                    }
                    // Link DeathRecipient BEFORE marking/sending open so any failed link closes pre-open cleanly.
                    try {
                        service.linkToDeath(deathRecipient, 0)
                    } catch (_: Throwable) {
                        applyAction(this@BoundHandle, stateMachine.onPreOpenFailed(attempt))
                        return
                    }
                    synchronized(bindLock) {
                        serviceBinder = service
                    }
                    if (!stateMachine.markOpenAttempted(attempt)) {
                        runCatching { service.unlinkToDeath(deathRecipient, 0) }
                        applyAction(this@BoundHandle, stateMachine.onPreOpenFailed(attempt))
                        return
                    }
                    // Perform blocking Binder TRANSACT_OPEN off the UI thread.
                    ipcExecutor.execute {
                        val outcome =
                            sendOpen(
                                service,
                                attempt.sessionId,
                                attempt.generation,
                                origin,
                                rawCookie,
                                callbackBinder,
                                ownerOnly = done == null,
                            )
                        applyAction(this@BoundHandle, stateMachine.onOpenOutcome(attempt, outcome))
                    }
                }

                override fun onServiceDisconnected(name: ComponentName) {
                    applyAction(this@BoundHandle, stateMachine.onBindingOrServiceDisconnected(attempt))
                }

                override fun onBindingDied(name: ComponentName) {
                    applyAction(this@BoundHandle, stateMachine.onBindingOrServiceDisconnected(attempt))
                }

                override fun onNullBinding(name: ComponentName) {
                    applyAction(this@BoundHandle, stateMachine.onBindingOrServiceDisconnected(attempt))
                }
            }
    }

    override fun open(origin: String, cookie: DesktopViewerCookie, closed: () -> Unit) =
        open(origin, cookie, closed, onDoneRequested)

    /** As [open], with the Done bound to this open; delivery stays attempt- and generation-checked. */
    override fun open(origin: String, cookie: DesktopViewerCookie, closed: () -> Unit, done: () -> Unit) =
        begin(origin, cookie, closed, done)

    override fun openOwner(origin: String, cookie: DesktopViewerCookie, closed: () -> Unit) =
        begin(origin, cookie, closed, null)

    private fun begin(origin: String, cookie: DesktopViewerCookie, closed: () -> Unit, done: (() -> Unit)?) {
        // Always consume synchronously inside open, even when disabled or refused.
        val raw = cookie.consume()
        val onceClosed = OnceCloseCallback(closed)
        if (
            !enabled() ||
                raw == null ||
                !DesktopViewerPolicy.isValidOrigin(origin) ||
                !DesktopViewerPolicy.isValidCookie(raw)
        ) {
            onceClosed.fire()
            return
        }
        val attempt = stateMachine.beginAttempt(UUID.randomUUID().toString(), onceClosed)
        if (attempt == null) {
            onceClosed.fire()
            return
        }
        val handle = BoundHandle(attempt, origin, raw, done)
        synchronized(bindLock) {
            activeHandle = handle
        }
        // Main process itself launches the fixed internal DesktopViewerActivity, so `:desk` needs no BAL grant.
        val bindFlags = Context.BIND_AUTO_CREATE or Context.BIND_IMPORTANT
        val bound =
            try {
                appContext.bindService(
                    Intent(appContext, DesktopViewerSessionService::class.java),
                    handle.connection,
                    bindFlags,
                )
            } catch (_: Throwable) {
                false
            }
        synchronized(bindLock) {
            handle.bound = bound
        }
        if (!bound) {
            applyAction(handle, stateMachine.onPreOpenFailed(attempt))
        }
    }

    override fun close() {
        val handle = synchronized(bindLock) { activeHandle } ?: return
        handle.cookieSlot.set(null)
        applyAction(handle, stateMachine.onCallerClose())
    }

    private fun applyAction(handle: BoundHandle, action: SurfaceAction) {
        when (action) {
            SurfaceAction.None -> Unit
            is SurfaceAction.LaunchActivity -> {
                // Launch fixed internal DesktopViewerActivity directly from main process (Android 14+ safe)
                // carrying ONLY the non-secret one-use claimId (zero cookies/origins/tokens in Intent).
                mainHandler.post {
                    val launched =
                        try {
                            val intent =
                                Intent().apply {
                                    component =
                                        ComponentName(
                                            appContext.packageName,
                                            DesktopViewerPolicy.FIXED_VIEWER_ACTIVITY_CLASS,
                                        )
                                    putExtra(DesktopViewerPolicy.EXTRA_OPAQUE_CLAIM_ID, action.claimId)
                                    addFlags(
                                        Intent.FLAG_ACTIVITY_NEW_TASK or
                                            Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS or
                                            Intent.FLAG_ACTIVITY_NO_HISTORY,
                                    )
                                }
                            appContext.startActivity(intent)
                            true
                        } catch (_: Throwable) {
                            false
                        }
                    if (!launched) {
                        applyAction(handle, stateMachine.onActivityLaunchFailed(handle.attempt))
                    }
                }
            }
            is SurfaceAction.RequestCloseOnce -> {
                ipcExecutor.execute {
                    val service = synchronized(bindLock) { handle.serviceBinder }
                    val outcome =
                        if (service == null) DesktopCloseSendOutcome.Uncertain
                        else sendClose(service, action.sessionId, action.generation)
                    applyAction(handle, stateMachine.onCloseSendOutcome(handle.attempt, outcome))
                }
            }
            is SurfaceAction.ConfirmClosed -> {
                cleanupAndFireClosed(handle)
            }
        }
    }

    private fun sendOpen(
        service: IBinder,
        sessionId: String,
        generation: Long,
        origin: String,
        cookie: String,
        callback: IBinder,
        ownerOnly: Boolean,
    ): DesktopOpenOutcome {
        val data = Parcel.obtain()
        val reply = Parcel.obtain()
        return try {
            data.writeInterfaceToken(SESSION_DESCRIPTOR)
            data.writeString(sessionId)
            data.writeLong(generation)
            data.writeString(origin)
            data.writeString(cookie)
            data.writeStrongBinder(callback)
            data.writeInt(if (ownerOnly) 1 else 0)
            val ok = service.transact(TRANSACT_OPEN, data, reply, 0)
            if (!ok || reply.dataAvail() < 4) return DesktopOpenOutcome.Uncertain
            reply.readException()
            if (reply.dataAvail() < 4) return DesktopOpenOutcome.Uncertain
            val status = reply.readInt()
            when (status) {
                DesktopViewerPolicy.OPEN_REPLY_REFUSED_MAGIC ->
                    DesktopViewerPolicy.decodeOpenReply(
                        transactOk = true,
                        hasStatus = true,
                        statusCode = status,
                        claimId = null,
                        trailingBytes = reply.dataAvail(),
                    )
                DesktopViewerPolicy.OPEN_REPLY_ACCEPTED_MAGIC -> {
                    if (reply.dataAvail() <= 0) return DesktopOpenOutcome.Uncertain
                    val claimId = reply.readString()
                    DesktopViewerPolicy.decodeOpenReply(
                        transactOk = true,
                        hasStatus = true,
                        statusCode = status,
                        claimId = claimId,
                        trailingBytes = reply.dataAvail(),
                    )
                }
                else -> DesktopOpenOutcome.Uncertain
            }
        } catch (_: Throwable) {
            // DeadObjectException can be Binder buffer exhaustion, not proof of process death.
            DesktopOpenOutcome.Uncertain
        } finally {
            data.recycle()
            reply.recycle()
        }
    }

    private fun sendClose(
        service: IBinder,
        sessionId: String,
        generation: Long,
    ): DesktopCloseSendOutcome {
        val data = Parcel.obtain()
        val reply = Parcel.obtain()
        return try {
            data.writeInterfaceToken(SESSION_DESCRIPTOR)
            data.writeString(sessionId)
            data.writeLong(generation)
            val ok = service.transact(TRANSACT_CLOSE, data, reply, 0)
            if (!ok || reply.dataAvail() < 4) return DesktopCloseSendOutcome.Uncertain
            reply.readException()
            if (reply.dataAvail() != 0) return DesktopCloseSendOutcome.Uncertain
            DesktopCloseSendOutcome.Sent
        } catch (_: Throwable) {
            // Never infer process death from exceptions or isBinderAlive; await DeathRecipient/teardown.
            DesktopCloseSendOutcome.Uncertain
        } finally {
            data.recycle()
            reply.recycle()
        }
    }

    private fun cleanupAndFireClosed(handle: BoundHandle) {
        val toUnbind: Boolean
        val service: IBinder?
        synchronized(bindLock) {
            handle.cookieSlot.set(null)
            toUnbind = handle.bound
            handle.bound = false
            service = handle.serviceBinder
            handle.serviceBinder = null
            if (activeHandle === handle) activeHandle = null
        }
        if (service != null) runCatching { service.unlinkToDeath(handle.deathRecipient, 0) }
        if (toUnbind) runCatching { appContext.unbindService(handle.connection) }
        handle.attempt.onClosed.fire()
    }
}
