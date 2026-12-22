package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp

/*
 * Native review for one narrow desktop Save. The site on the agent's desktop attempted a Save.
 * The backend holds it and sends a display payload. The person sees the exact destination and
 * note, then chooses Cancel or Save.
 *
 * Internal and not wired to any host. No network, no persistence, no logging.
 *
 * - Cancel is the default. Save is never chosen by a gesture, timer or event, only by an
 *   explicit Save tap, and at most once per reviewId.
 * - Every outcome names the reviewId it answers, so stale replies do nothing.
 * - Background, disconnect and expiry never decide.
 * - A lost Save reply is shown as unknown and never retried.
 * - While a Save is unknown, no other review can replace it.
 * - No Resume coupling.
 */

/** Most reviews one model will ever show. Past this, present() refuses: fail closed. */
internal const val DesktopSaveSeenCap = 64

/** Exactly the one supported path. */
internal const val DesktopSavePath = "/save"

/** A validated display payload, bound to one desktop session. toString() is redacted. */
internal class DesktopSaveReview
private constructor(
    val ids: DesktopSessionIds,
    val reviewId: String,
    val origin: String,
    val note: String,
) {
    /** The exact destination shown in full: canonical origin plus "/save". */
    val destination: String
        get() = origin + DesktopSavePath

    override fun toString() = "DesktopSaveReview(redacted)"

    companion object {
        /** Throws [DesktopWireError] unless every field is exactly in the supported shape. */
        fun of(ids: DesktopSessionIds, reviewId: String, origin: String, path: String, note: String): DesktopSaveReview {
            if (!desktopUuidV4(reviewId) || !desktopSaveOrigin(origin) || path != DesktopSavePath || !desktopSaveNote(note))
                throw DesktopWireError()
            return DesktopSaveReview(ids, reviewId, origin, note)
        }
    }
}

/**
 * Canonical HTTPS origin: "https://host[:port]", all lowercase ASCII. No user info, path, query,
 * fragment, trailing dot or default port.
 */
internal fun desktopSaveOrigin(origin: String): Boolean {
    if (desktopOrigin(origin) != origin) return false
    if (origin.any { it.code !in 0x21..0x7e } || origin != origin.lowercase()) return false
    val hostPort = origin.removePrefix("https://")
    val host = hostPort.substringBefore(':')
    if (host.isEmpty() || host.endsWith('.')) return false
    if (':' in hostPort) {
        val port = hostPort.substringAfter(':')
        if (port.isEmpty() || port.startsWith('0') || port.toIntOrNull()?.takeIf { it in 1..65535 && it != 443 } == null)
            return false
    }
    return true
}

/**
 * One line of printable ASCII, 1 to 256 characters, not only spaces. It is shown verbatim, so
 * printable-only means it cannot hide text or break the layout.
 */
internal fun desktopSaveNote(note: String): Boolean =
    note.length in 1..256 && note.all { it.code in 0x20..0x7e } && note.isNotBlank()

internal enum class DesktopSaveOutcome {
    /** The backend confirmed the Save happened. */
    Saved,

    /** The backend refused it. Nothing was saved. */
    NotSaved,

    /** The person chose Cancel. Save was never sent. */
    Cancelled,

    /** Background or disconnect before a choice. Save was never sent. */
    Closed,

    /** Expired before a choice. Save was never sent. */
    Expired,

    /** Save was sent and its reply was lost. Never retried. */
    Unknown,
}

internal sealed interface DesktopSaveReviewState {
    data object Idle : DesktopSaveReviewState

    class Reviewing(val review: DesktopSaveReview) : DesktopSaveReviewState {
        override fun toString() = "Reviewing"
    }

    class Saving(val review: DesktopSaveReview) : DesktopSaveReviewState {
        override fun toString() = "Saving"
    }

    class Finished(val outcome: DesktopSaveOutcome, internal val reviewId: String) : DesktopSaveReviewState {
        override fun toString() = "Finished($outcome)"
    }
}

/**
 * Host callbacks. They are called only from explicit taps, at most once per review. Each receives
 * the review the person saw. A throwing [save] counts as a lost reply.
 */
internal class DesktopSaveReviewCallbacks(
    val save: (DesktopSaveReview) -> Unit,
    val cancel: (DesktopSaveReview) -> Unit,
)

/** One-time decision model for a single desktop session. In memory only. */
internal class DesktopSaveReviewModel(
    private val ids: DesktopSessionIds,
    private val callbacks: DesktopSaveReviewCallbacks,
) {
    private val lock = Any()
    private val seen = HashSet<String>()
    private var current by mutableStateOf<DesktopSaveReviewState>(DesktopSaveReviewState.Idle)

    val state: DesktopSaveReviewState
        get() = synchronized(lock) { current }

    override fun toString() = "DesktopSaveReviewModel"

    /**
     * Shows [review]. It is refused, returning false, and nothing is remembered about it, if:
     * - it belongs to another session;
     * - its reviewId was already shown;
     * - another review is open or saving;
     * - an earlier Save is still unknown (until that same reviewId's saveConfirmed or saveRefused);
     * - [DesktopSaveSeenCap] reviews were already shown.
     * A refused review may be presented again later.
     */
    fun present(review: DesktopSaveReview): Boolean =
        synchronized(lock) {
            val s = current
            val free = s is DesktopSaveReviewState.Idle ||
                (s is DesktopSaveReviewState.Finished && s.outcome != DesktopSaveOutcome.Unknown)
            if (review.ids != ids || !free || review.reviewId in seen || seen.size >= DesktopSaveSeenCap) return false
            seen += review.reviewId
            current = DesktopSaveReviewState.Reviewing(review)
            true
        }

    // ---- Explicit taps: the only paths that call the host. ----

    /** Save tap for [reviewId], the id the button was drawn for. Returns true if the host was asked. */
    fun save(reviewId: String): Boolean {
        val review =
            synchronized(lock) {
                val s = current as? DesktopSaveReviewState.Reviewing ?: return false
                if (s.review.reviewId != reviewId) return false
                current = DesktopSaveReviewState.Saving(s.review)
                s.review
            }
        try {
            callbacks.save(review)
        } catch (_: Exception) {
            lost(reviewId)
        }
        return true
    }

    /** Cancel tap, or back, for [reviewId]. Save was never sent, so the result is final. */
    fun cancel(reviewId: String): Boolean {
        val review =
            synchronized(lock) {
                val s = current as? DesktopSaveReviewState.Reviewing ?: return false
                if (s.review.reviewId != reviewId) return false
                current = DesktopSaveReviewState.Finished(DesktopSaveOutcome.Cancelled, reviewId)
                s.review
            }
        try {
            callbacks.cancel(review)
        } catch (_: Exception) {
            // Nothing was saved either way. The backend expires the held Save.
        }
        return true
    }

    // ---- Host outcomes: only move state, never call the host. Stale reviewIds are ignored. ----

    /** The backend confirmed the Save. This also settles an earlier lost reply for the same id. */
    fun saveConfirmed(reviewId: String) = answer(reviewId, DesktopSaveOutcome.Saved)

    /** The backend refused the Save. This also settles an earlier lost reply for the same id. */
    fun saveRefused(reviewId: String) = answer(reviewId, DesktopSaveOutcome.NotSaved)

    /** The Save reply for [reviewId] was lost. The result stays unknown. Never retry. */
    fun replyLost(reviewId: String) = lost(reviewId)

    /** The review expired. Before a choice, this closes it unsaved. While saving, the result is unknown. */
    fun expired(reviewId: String) =
        change { s ->
            when {
                s is DesktopSaveReviewState.Reviewing && s.review.reviewId == reviewId ->
                    DesktopSaveReviewState.Finished(DesktopSaveOutcome.Expired, reviewId)
                s is DesktopSaveReviewState.Saving && s.review.reviewId == reviewId ->
                    DesktopSaveReviewState.Finished(DesktopSaveOutcome.Unknown, reviewId)
                else -> null
            }
        }

    /** Transport lost. An open review closes unsaved. A pending Save becomes unknown. */
    fun disconnected() = interrupt()

    /** The app went to the background. Same as [disconnected], so nothing is decided while unseen. */
    fun backgrounded() = interrupt()

    private fun interrupt() =
        change { s ->
            when (s) {
                is DesktopSaveReviewState.Reviewing ->
                    DesktopSaveReviewState.Finished(DesktopSaveOutcome.Closed, s.review.reviewId)
                is DesktopSaveReviewState.Saving ->
                    DesktopSaveReviewState.Finished(DesktopSaveOutcome.Unknown, s.review.reviewId)
                else -> null
            }
        }

    private fun lost(reviewId: String) =
        change { s ->
            if (s is DesktopSaveReviewState.Saving && s.review.reviewId == reviewId)
                DesktopSaveReviewState.Finished(DesktopSaveOutcome.Unknown, reviewId)
            else null
        }

    private fun answer(reviewId: String, outcome: DesktopSaveOutcome) =
        change { s ->
            val pending =
                (s is DesktopSaveReviewState.Saving && s.review.reviewId == reviewId) ||
                    (s is DesktopSaveReviewState.Finished && s.outcome == DesktopSaveOutcome.Unknown && s.reviewId == reviewId)
            if (pending) DesktopSaveReviewState.Finished(outcome, reviewId) else null
        }

    private fun change(next: (DesktopSaveReviewState) -> DesktopSaveReviewState?) {
        synchronized(lock) { next(current)?.let { current = it } }
    }
}

/**
 * What the card shows. [destination] and [note] are present only while the review is visible,
 * and are always the full text. [reviewId] is what the buttons act on. [choices] means Cancel and
 * Save are offered.
 */
internal class DesktopSaveReviewPresentation(
    val status: String,
    val destination: String?,
    val note: String?,
    val reviewId: String?,
    val choices: Boolean,
    val warning: Boolean,
) {
    override fun toString() = "DesktopSaveReviewPresentation"
}

internal const val DesktopSaveAttempted = "A site on the desktop tried to save. Nothing is saved unless you choose Save."

internal fun desktopSaveReviewPresentation(state: DesktopSaveReviewState): DesktopSaveReviewPresentation =
    when (state) {
        DesktopSaveReviewState.Idle -> DesktopSaveReviewPresentation("No save to review.", null, null, null, false, false)
        is DesktopSaveReviewState.Reviewing ->
            DesktopSaveReviewPresentation(
                DesktopSaveAttempted,
                state.review.destination,
                state.review.note,
                state.review.reviewId,
                choices = true,
                warning = false,
            )
        is DesktopSaveReviewState.Saving ->
            DesktopSaveReviewPresentation(
                "Saving… Waiting for an answer.",
                state.review.destination,
                state.review.note,
                null,
                choices = false,
                warning = false,
            )
        is DesktopSaveReviewState.Finished ->
            when (state.outcome) {
                DesktopSaveOutcome.Saved -> DesktopSaveReviewPresentation("Saved.", null, null, null, false, false)
                DesktopSaveOutcome.NotSaved ->
                    DesktopSaveReviewPresentation("Not saved. The save was refused.", null, null, null, false, true)
                DesktopSaveOutcome.Cancelled ->
                    DesktopSaveReviewPresentation("Cancelled. Nothing was saved.", null, null, null, false, false)
                DesktopSaveOutcome.Closed ->
                    DesktopSaveReviewPresentation(
                        "This request closed before you chose. Nothing was saved.",
                        null, null, null, false, true,
                    )
                DesktopSaveOutcome.Expired ->
                    DesktopSaveReviewPresentation("This request expired. Nothing was saved.", null, null, null, false, true)
                DesktopSaveOutcome.Unknown ->
                    DesktopSaveReviewPresentation(
                        "Connection lost. It's not known whether it saved. New save requests wait until this is settled.",
                        null, null, null, false, true,
                    )
            }
    }

/** Inline card. Rendering reads state only. Taps are the only actions; Cancel comes first. */
@Composable
internal fun DesktopSaveReviewCard(model: DesktopSaveReviewModel, modifier: Modifier = Modifier) {
    val p = desktopSaveReviewPresentation(model.state)
    SoftCard(modifier = modifier) {
        Text("Save request", style = MaterialTheme.typography.titleMedium, modifier = Modifier.semantics { heading() })
        Text(
            p.status,
            color = if (p.warning) WarmError else Stone,
            modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
        )
        if (p.destination != null) {
            Text("Destination", style = MaterialTheme.typography.labelLarge)
            Text(p.destination, softWrap = true)
        }
        if (p.note != null) {
            Text("Note", style = MaterialTheme.typography.labelLarge)
            Text(p.note, softWrap = true)
        }
        val id = p.reviewId
        if (p.choices && id != null)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                TextButton(onClick = { model.cancel(id) }) { Text("Cancel") }
                TextButton(onClick = { model.save(id) }) { Text("Save") }
            }
    }
}
