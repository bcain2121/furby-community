package app.furby.android

import androidx.compose.runtime.*
import java.net.URLEncoder
import java.util.UUID
import kotlinx.coroutines.*
import org.json.JSONObject

/** Owner-only policy editor. Reconnection never submits a saved mutation. */
class PeerPolicyController(
    context: PlatformContext,
    private val scope: CoroutineScope,
    private val denied: (String) -> Unit,
) {
    private val storage =
        context.getSharedPreferences("peer-policy-drafts", PlatformContext.MODE_PRIVATE)
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var epoch = 0
    private var listSerial = 0
    private var detailSerial = 0
    private var fileSerial = 0
    private var reviewSerial = 0
    private var metadataSerial = 0
    var profileId by mutableStateOf<String?>(null)
        private set

    var mode by mutableStateOf("list")
        private set

    var links by mutableStateOf<List<PeerLink>>(emptyList())
        private set

    var next by mutableStateOf<String?>(null)
        private set

    var before by mutableStateOf<String?>(null)
        private set

    var current by mutableStateOf<PeerLink?>(null)
        private set

    var draft by mutableStateOf<PeerDraft?>(null)
        private set

    var review by mutableStateOf<PeerReview?>(null)
        private set

    var pending by mutableStateOf<PeerMutation?>(null)
        private set

    var files by mutableStateOf<List<ArtifactRecord>>(emptyList())
        private set

    var fileDetails by mutableStateOf<Map<String, ArtifactRecord>>(emptyMap())
        private set

    var fileQuery by mutableStateOf("")
        private set

    var fileNext by mutableStateOf<String?>(null)
        private set

    var fileBefore by mutableStateOf<String?>(null)
        private set

    var busy by mutableStateOf(false)
        private set

    var loading by mutableStateOf(false)
        private set

    var inspecting by mutableStateOf(false)
        private set

    var filesLoading by mutableStateOf(false)
        private set

    var error by mutableStateOf<String?>(null)
        private set

    var notice by mutableStateOf<String?>(null)
        private set

    var recoveryBlocked by mutableStateOf(false)
        private set

    private fun pendingKey(id: String) = "pending:$id"

    private fun draftKey(id: String, profile: String) = "draft:$id:$profile"

    fun bind(client: FurbyApi?, id: String?) {
        if (api === client && installation == id) return
        val old = installation
        epoch++
        listSerial++
        detailSerial++
        fileSerial++
        reviewSerial++
        metadataSerial++
        api = client
        installation = id
        busy = false
        loading = false
        inspecting = false
        filesLoading = false
        if (old != id || client == null) {
            if (client == null && old != null) {
                val edit = storage.edit()
                storage.all.keys.filter { it.contains(old) }.forEach { edit.remove(it) }
                edit.commit()
            }
            profileId = null
            mode = "list"
            links = emptyList()
            current = null
            draft = null
            review = null
            fileDetails = emptyMap()
            files = emptyList()
            error = null
            notice = null
            before = null
            next = null
        }
        recoveryBlocked = false
        pending =
            id?.let { storage.getString(pendingKey(it), null) }
                ?.let {
                    try {
                        PeerMutation.from(it)
                    } catch (_: Exception) {
                        recoveryBlocked = true
                        error =
                            "A saved permission change could not be read. Permission editing is locked; its server receipt needs review before removing local recovery data."
                        null
                    }
                }
    }

    fun enter(id: String) {
        if (profileId != id) {
            profileId = id
            mode = "list"
            before = null
            current = null
            review = null
            if (!recoveryBlocked) error = null
            notice = null
            detailSerial++
            reviewSerial++
            fileSerial++
            metadataSerial++
            busy = false
            inspecting = false
            filesLoading = false
            files = emptyList()
            fileDetails = emptyMap()
            draft =
                installation
                    ?.let { storage.getString(draftKey(it, id), null) }
                    ?.let {
                        try {
                            PeerDraft.from(JSONObject(it))
                        } catch (_: Exception) {
                            null
                        }
                    }
        }
        load()
        if (mode == "detail") current?.let { open(it.id) }
    }

    fun clearError() {
        error = null
        notice = null
    }

    private fun fail(e: Throwable) {
        if (e is CancellationException) return
        if (e is ApiFailure && e.status == 401) {
            denied(e.message ?: "Pair this device again")
            return
        }
        error = e.message ?: "This permission request did not finish."
    }

    fun load(older: Boolean = false, latest: Boolean = false) {
        val client = api ?: return
        val target = profileId ?: return
        val generation = epoch
        val serial = ++listSerial
        if (latest) before = null else if (older) before = next ?: return
        val cursor = before
        loading = true
        scope.launch {
            try {
                val page =
                    client.request(
                        "/v1/peer-links?agentId=$target" +
                            (cursor?.let { "&before=" + URLEncoder.encode(it, "UTF-8") } ?: "")
                    )
                if (epoch != generation || serial != listSerial || profileId != target)
                    return@launch
                links = page.getJSONArray("links").items(PeerLink::from)
                next = page.optionalText("nextBefore")
            } catch (e: Exception) {
                if (epoch == generation && serial == listSerial) fail(e)
            } finally {
                if (epoch == generation && serial == listSerial) loading = false
            }
        }
    }

    fun updated(id: String) {
        load()
        if (current?.id == id && mode == "detail") open(id)
    }

    fun identityUpdated(id: String) {
        load()
        current
            ?.takeIf { mode == "detail" && (it.senderId == id || it.recipientId == id) }
            ?.let { open(it.id) }
    }

    private fun rememberFiles(records: List<ArtifactRecord>) {
        val pinned =
            draft?.artifactVersionIds.orEmpty() +
                current?.artifactVersionIds.orEmpty() +
                pending?.draft?.artifactVersionIds.orEmpty() +
                files.map { it.id }
        fileDetails = (fileDetails + records.associateBy { it.id }).filterKeys { it in pinned }
    }

    fun open(id: String) {
        val client = api ?: return
        val generation = epoch
        val serial = ++detailSerial
        current = null
        mode = "detail"
        inspecting = true
        error = null
        scope.launch {
            try {
                val link = PeerLink.from(client.request("/v1/peer-links/$id"))
                if (epoch != generation || serial != detailSerial) return@launch
                current = link
                fetchFileDetails(link.artifactVersionIds)
            } catch (e: Exception) {
                if (epoch == generation && serial == detailSerial) fail(e)
            } finally {
                if (epoch == generation && serial == detailSerial) inspecting = false
            }
        }
    }

    private fun save(value: PeerDraft) {
        val id = installation ?: throw IllegalStateException("Reconnect before editing permissions")
        val profile = profileId ?: return
        check(storage.edit().putString(draftKey(id, profile), value.json().toString()).commit()) {
            "Could not save this permission draft"
        }
        draft = value
    }

    fun edit(change: (PeerDraft) -> PeerDraft) {
        if (busy || pending != null || recoveryBlocked) return
        val value = draft ?: return
        try {
            save(change(value))
            review = null
            error = null
            notice = null
        } catch (e: Exception) {
            fail(e)
        }
    }

    fun create() {
        if (busy || pending != null || recoveryBlocked) return
        profileId?.let {
            try {
                save(PeerDraft(it))
                mode = "edit"
                error = null
                notice = null
            } catch (e: Exception) {
                fail(e)
            }
        }
    }

    fun resumeDraft() {
        if (draft != null && pending == null) {
            mode = "edit"
            error = null
            fetchFileDetails(draft!!.artifactVersionIds)
        }
    }

    fun editCurrent(reverse: Boolean = false) {
        if (busy || pending != null || recoveryBlocked) return
        val link = current ?: return
        try {
            save(
                if (reverse)
                    link
                        .draft()
                        .copy(
                            senderId = link.recipientId,
                            recipientId = link.senderId,
                            id = null,
                            revision = null,
                            parentId = null,
                            allowCompanionAllocation = false,
                        )
                else link.draft()
            )
            mode = "edit"
            review = null
            error = null
            fetchFileDetails(link.artifactVersionIds)
        } catch (e: Exception) {
            fail(e)
        }
    }

    fun context() {
        if (!busy && pending == null) {
            mode = "context"
            draft?.let { fetchFileDetails(it.artifactVersionIds) }
        }
    }

    fun pickFiles() {
        if (!busy) {
            mode = "files"
            fileBefore = null
            fileQuery = ""
            loadFiles()
        }
    }

    private fun fetchFileDetails(ids: List<String>) {
        val client = api ?: return
        val generation = epoch
        val serial = ++metadataSerial
        scope.launch {
            for (id in ids) try {
                val file = ArtifactRecord.from(client.request("/v1/artifact-versions/$id"))
                if (generation != epoch || serial != metadataSerial) return@launch
                rememberFiles(listOf(file))
            } catch (e: Exception) {
                if (generation == epoch && serial == metadataSerial) fail(e)
            }
        }
    }

    fun searchFiles(value: String) {
        fileQuery = value.take(500)
        fileBefore = null
        loadFiles()
    }

    fun loadFiles(older: Boolean = false, latest: Boolean = false) {
        val client = api ?: return
        val generation = epoch
        val serial = ++fileSerial
        if (latest) fileBefore = null else if (older) fileBefore = fileNext ?: return
        val query = fileQuery
        val cursor = fileBefore
        filesLoading = true
        scope.launch {
            try {
                val page =
                    client.request(
                        "/v1/artifacts?query=" +
                            URLEncoder.encode(query, "UTF-8") +
                            (cursor?.let { "&before=" + URLEncoder.encode(it, "UTF-8") } ?: "")
                    )
                if (generation != epoch || serial != fileSerial) return@launch
                files = page.getJSONArray("artifacts").items(ArtifactRecord::from)
                fileNext = page.optionalText("nextBefore")
                rememberFiles(files)
            } catch (e: Exception) {
                if (generation == epoch && serial == fileSerial) fail(e)
            } finally {
                if (generation == epoch && serial == fileSerial) filesLoading = false
            }
        }
    }

    fun selectFile(file: ArtifactRecord) {
        val value = draft ?: return
        if (
            file.id !in value.artifactVersionIds &&
                (!file.available || value.artifactVersionIds.size >= 3)
        ) {
            error = "Choose up to three available versions."
            return
        }
        edit {
            it.copy(
                artifactVersionIds =
                    if (file.id in it.artifactVersionIds) it.artifactVersionIds - file.id
                    else it.artifactVersionIds + file.id
            )
        }
        rememberFiles(listOf(file))
    }

    fun prepare(agents: List<Agent>, rebase: Boolean = false, revoke: Boolean = false) {
        if (busy || pending != null || recoveryBlocked) return
        val value = if (revoke) current?.draft() else draft
        if (value == null) return
        if (!revoke)
            value.problem(agents)?.let {
                error = it
                return
            }
        val client = api ?: return
        val generation = epoch
        val serial = ++reviewSerial
        busy = true
        error = null
        scope.launch {
            try {
                val saved = value.id?.let { PeerLink.from(client.request("/v1/peer-links/$it")) }
                if (generation != epoch || serial != reviewSerial) return@launch
                if (
                    saved != null &&
                        ((!rebase &&
                            (saved.revision != value.revision || saved.status == "revoked")) ||
                            (rebase && saved.revision != current?.revision))
                ) {
                    current = saved
                    mode = "detail"
                    error =
                        "The saved direction changed. Your draft is kept. Compare it with the current direction before reviewing again."
                    return@launch
                }
                if (saved?.status == "revoked")
                    throw IllegalStateException(
                        "This direction was revoked. Create a new direction and review it separately."
                    )
                val fresh =
                    if (rebase && saved != null)
                        value.copy(revision = saved.revision, parentId = saved.parentId)
                    else value
                val selected = mutableListOf<ArtifactRecord>()
                if (!revoke)
                    for (id in fresh.artifactVersionIds) {
                        selected.add(
                            ArtifactRecord.from(client.request("/v1/artifact-versions/$id"))
                        )
                    }
                if (generation != epoch || serial != reviewSerial) return@launch
                if (!revoke) {
                    require(selected.all { it.available }) {
                        "A selected version is unavailable. Remove it or choose another version."
                    }
                    require(selected.sumOf { it.bytes } <= 16L * 1024 * 1024) {
                        "Selected files exceed 16 MiB."
                    }
                    save(fresh)
                }
                rememberFiles(selected)
                review = PeerReview(fresh, selected, saved)
                mode = if (revoke) "revoke" else "review"
            } catch (e: Exception) {
                if (generation == epoch && serial == reviewSerial) fail(e)
            } finally {
                if (generation == epoch && serial == reviewSerial) busy = false
            }
        }
    }

    fun confirm() {
        if (busy || pending != null || recoveryBlocked) return
        val value = review?.draft ?: return
        val target = profileId ?: return
        val body =
            if (mode == "revoke") JSONObject().put("revision", value.revision)
            else
                value.fields().apply {
                    if (value.id == null) {
                        put("senderId", value.senderId)
                        put("recipientId", value.recipientId)
                    } else put("revision", value.revision)
                }
        body.put("requestKey", UUID.randomUUID().toString())
        val mutation =
            PeerMutation(
                target,
                if (mode == "revoke") "DELETE" else if (value.id != null) "PATCH" else "POST",
                "/v1/peer-links" + (value.id?.let { "/$it" } ?: ""),
                body.toString(),
                value,
            )
        val id = installation ?: return
        if (!storage.edit().putString(pendingKey(id), mutation.json()).commit()) {
            error = "Could not save this change for a safe retry."
            return
        }
        pending = mutation
        submit(mutation)
    }

    fun retry() {
        if (!busy) pending?.let(::submit)
    }

    fun inspectPending() {
        val value = pending ?: return
        review =
            PeerReview(value.draft, value.draft.artifactVersionIds.mapNotNull { fileDetails[it] })
        mode = "pending"
        fetchFileDetails(value.draft.artifactVersionIds)
    }

    private fun submit(value: PeerMutation) {
        val client = api ?: return
        val id = installation ?: return
        val generation = epoch
        busy = true
        error = null
        scope.launch {
            try {
                val result = client.request(value.path, value.method, JSONObject(value.body))
                val link = PeerLink.from(result.getJSONObject("link"))
                if (epoch != generation) return@launch
                check(storage.edit().remove(pendingKey(id)).commit()) {
                    "Permission acknowledged, but its local receipt could not be cleared. Retry the saved change."
                }
                pending = null
                review = null
                if (profileId == value.profileId) {
                    current = link
                    mode = "detail"
                    if (value.method != "DELETE") {
                        storage.edit().remove(draftKey(id, value.profileId)).commit()
                        draft = null
                    }
                    notice =
                        if (link.revision > result.getInt("acceptedRevision"))
                            "Your change was saved, then this direction changed again. Showing the current revision."
                        else if (value.method == "DELETE") "Direction revoked."
                        else
                            "Direction saved. Replies need a separately approved reverse direction."
                } else {
                    mode = "list"
                    notice =
                        "The saved change was acknowledged. Open its identity to inspect the direction."
                }
                load()
            } catch (e: Exception) {
                if (epoch == generation) {
                    if (e is ApiFailure && e.status in listOf(400, 403, 404, 409, 413, 422, 429)) {
                        if (storage.edit().remove(pendingKey(id)).commit()) {
                            pending = null
                            review = null
                            mode =
                                if (profileId == value.profileId) {
                                    if (value.method == "DELETE") "detail" else "edit"
                                } else "list"
                        }
                    }
                    fail(e)
                }
            } finally {
                if (epoch == generation) busy = false
            }
        }
    }

    fun back(): Boolean {
        if (busy) return true
        reviewSerial++
        detailSerial++
        mode =
            when (mode) {
                "files" -> "context"
                "context",
                "review" -> "edit"
                "revoke" -> "detail"
                "edit",
                "detail",
                "pending" -> "list"
                else -> return false
            }
        review = null
        error = null
        notice = null
        return true
    }
}
