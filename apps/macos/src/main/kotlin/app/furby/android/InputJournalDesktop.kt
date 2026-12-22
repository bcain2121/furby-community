package app.furby.android

import java.io.File
import java.security.MessageDigest
import java.sql.DriverManager
import java.sql.ResultSet
import java.time.Instant
import java.util.UUID
import kotlinx.coroutines.*
import org.json.JSONArray
import org.json.JSONObject

/** App-private desktop send attempts. Authorization forms never enter this journal. */
class InputJournal(context: PlatformContext, directory: File = context.noBackupFilesDir) :
    AutoCloseable {
    companion object {
        private val processInstance = UUID.randomUUID().toString()
        const val MAX_REQUESTS = 10000
        const val MAX_ATTEMPTS = 50000
    }

    private val root = privateDirectory(File(directory, "owner-input-journal"))
    private val db =
        DriverManager.getConnection("jdbc:sqlite:" + File(root, "history.sqlite").absolutePath)
    private var activeInstallation: String? = null
    private var bindingRequired = false
    private var bindingEpoch = 0L

    init {
        privateClientFile(File(root, "history.sqlite"))
        db.createStatement().use {
            it.execute("PRAGMA foreign_keys=ON")
            it.execute(
                "CREATE TABLE IF NOT EXISTS requests(id INTEGER PRIMARY KEY AUTOINCREMENT,installation TEXT NOT NULL,request_key TEXT NOT NULL,agent_id TEXT NOT NULL,agent_name TEXT NOT NULL,thread_id TEXT NOT NULL,kind TEXT NOT NULL,text TEXT NOT NULL,text_redacted INTEGER NOT NULL,payload_hash TEXT NOT NULL,attachments TEXT NOT NULL,voice_id TEXT,targets TEXT NOT NULL,created_at TEXT NOT NULL,confirmed_at TEXT,confirmed_run_id TEXT,task_id TEXT,UNIQUE(installation,request_key))"
            )
            it.execute(
                "CREATE TABLE IF NOT EXISTS attempts(id INTEGER PRIMARY KEY AUTOINCREMENT,attempt_id TEXT NOT NULL UNIQUE,request_id INTEGER NOT NULL REFERENCES requests(id) ON DELETE CASCADE,process_instance TEXT NOT NULL,started_at TEXT NOT NULL,ended_at TEXT,state TEXT NOT NULL,http_status INTEGER,error_kind TEXT,run_id TEXT)"
            )
            it.execute(
                "CREATE INDEX IF NOT EXISTS request_scope ON requests(installation,agent_id,id)"
            )
            it.execute("CREATE INDEX IF NOT EXISTS attempt_request ON attempts(request_id,id)")
        }
        update(
            "UPDATE attempts SET state='unconfirmed',error_kind='process-restart' WHERE state='started' AND process_instance!=?",
            processInstance,
        )
    }

    private fun update(sql: String, vararg args: Any?): Int =
        db.prepareStatement(sql).use { p ->
            args.forEachIndexed { i, value -> p.setObject(i + 1, value) }
            p.executeUpdate()
        }

    private fun <T> query(sql: String, vararg args: Any?, read: (ResultSet) -> T): T =
        db.prepareStatement(sql).use { p ->
            args.forEachIndexed { i, value -> p.setObject(i + 1, value) }
            p.executeQuery().use(read)
        }

    private fun <T> transaction(block: () -> T): T {
        db.autoCommit = false
        try {
            val result = block()
            db.commit()
            return result
        } catch (e: Throwable) {
            db.rollback()
            throw e
        } finally {
            db.autoCommit = true
        }
    }

    private fun now() = Instant.now().toString()

    @Synchronized
    fun bind(installation: String?) {
        if (bindingRequired && activeInstallation == installation) return
        bindingEpoch++
        bindingRequired = true
        activeInstallation = installation
    }

    @Synchronized
    private fun beginBound(input: InputEnvelope, epoch: Long): String {
        check(epoch == bindingEpoch) { "The journal connection changed before dispatch" }
        return begin(input)
    }

    @Synchronized
    private fun checkBound(input: InputEnvelope, epoch: Long) {
        check(
            epoch == bindingEpoch && (!bindingRequired || activeInstallation == input.installation)
        ) {
            "The journal connection changed before dispatch"
        }
    }

    fun begin(input: InputEnvelope) =
        begin(
            input.installation,
            input.requestKey,
            input.agentId,
            input.agentName,
            input.threadId,
            input.kind,
            input.text,
            input.attachments,
            input.voiceId,
            input.targets,
            input.taskId,
        )

    suspend fun transmit(
        input: InputEnvelope,
        definitiveRejection: Boolean = true,
        submit: suspend () -> JSONObject,
        validate: (JSONObject) -> String?,
    ): JSONObject {
        val epoch = synchronized(this) { bindingEpoch }
        val attempt = withContext(Dispatchers.IO) { beginBound(input, epoch) }
        var confirmed = false
        try {
            checkBound(input, epoch)
            val response = submit()
            val runId = validate(response)
            confirmed = true
            withContext(NonCancellable + Dispatchers.IO) {
                finish(input.installation, attempt, "accepted", runId)
            }
            return response
        } catch (e: Exception) {
            if (!confirmed)
                withContext(NonCancellable + Dispatchers.IO) {
                    runCatching {
                        val api = e as? ApiFailure
                        val rejected =
                            definitiveRejection &&
                                api?.fromFurby == true &&
                                api.status in 400..499 &&
                                api.status != 408
                        finish(
                            input.installation,
                            attempt,
                            if (rejected) "rejected" else "unconfirmed",
                            httpStatus = api?.status,
                            errorKind =
                                when {
                                    e is CancellationException -> "client-cancelled"
                                    api?.status == 401 -> "authorization"
                                    api != null -> "gateway"
                                    e is java.io.IOException -> "network"
                                    else -> "local-receipt"
                                },
                        )
                    }
                }
            throw e
        }
    }

    @Synchronized
    fun begin(
        installation: String,
        requestKey: String,
        agentId: String,
        agentName: String,
        threadId: String,
        kind: String,
        text: String,
        attachments: List<String> = emptyList(),
        voiceId: String? = null,
        targets: List<String> = emptyList(),
        taskId: String? = null,
    ): String {
        listOf(installation, requestKey, agentId, threadId).forEach {
            require(UUID.fromString(it).toString() == it)
        }
        require(kind in listOf("message", "guidance", "stop", "run-stop"))
        require(!protectedAuthInput(text)) { "Authorization input cannot enter the debug journal" }
        require(text.length <= 32000 && attachments.size <= 3 && targets.size <= 10)
        check(!bindingRequired || activeInstallation == installation) {
            "This installation no longer has a local journal session"
        }
        (attachments + targets + listOfNotNull(voiceId, taskId)).forEach {
            require(UUID.fromString(it).toString() == it)
        }
        val hash =
            MessageDigest.getInstance("SHA-256")
                .digest(
                    JSONObject()
                        .put("agent", agentId)
                        .put("thread", threadId)
                        .put("kind", kind)
                        .put("text", text)
                        .put("attachments", JSONArray(attachments))
                        .put("voice", voiceId ?: JSONObject.NULL)
                        .put("targets", JSONArray(targets))
                        .apply { if (taskId != null) put("taskId", taskId) }
                        .toString()
                        .toByteArray()
                )
                .joinToString("") { "%02x".format(it) }
        return transaction {
            var request =
                query(
                    "SELECT id,payload_hash FROM requests WHERE installation=? AND request_key=?",
                    installation,
                    requestKey,
                ) {
                    if (it.next()) {
                        require(it.getString("payload_hash") == hash) {
                            "This send key belongs to a different recorded input"
                        }
                        it.getLong("id")
                    } else null
                }
            require(count("attempts") < MAX_ATTEMPTS) {
                "Local attempt history is full. Export or clear it before sending."
            }
            if (request == null) {
                require(count("requests") < MAX_REQUESTS) {
                    "Local input history is full. Export or clear it before sending."
                }
                val cleaned = redactDebugText(text)
                update(
                    "INSERT INTO requests(installation,request_key,agent_id,agent_name,thread_id,kind,text,text_redacted,payload_hash,attachments,voice_id,targets,created_at,task_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    installation,
                    requestKey,
                    agentId,
                    agentName,
                    threadId,
                    kind,
                    cleaned,
                    if (cleaned != text) 1 else 0,
                    hash,
                    JSONArray(attachments).toString(),
                    voiceId,
                    JSONArray(targets).toString(),
                    now(),
                    taskId,
                )
                request =
                    query("SELECT last_insert_rowid() AS id") {
                        it.next()
                        it.getLong("id")
                    }
            }
            val attempt = UUID.randomUUID().toString()
            update(
                "INSERT INTO attempts(attempt_id,request_id,process_instance,started_at,state) VALUES(?,?,?,?,?)",
                attempt,
                request,
                processInstance,
                now(),
                "started",
            )
            attempt
        }
    }

    private fun count(table: String) =
        query("SELECT count(*) AS count FROM $table") {
            it.next()
            it.getLong("count")
        }

    @Synchronized
    fun finish(
        installation: String,
        attempt: String,
        state: String,
        runId: String? = null,
        httpStatus: Int? = null,
        errorKind: String? = null,
    ) {
        require(state in listOf("accepted", "unconfirmed", "rejected", "local-no-work"))
        runId?.let { UUID.fromString(it) }
        val safeError = errorKind?.takeIf { it.matches(Regex("[a-z0-9_-]{1,100}")) }
        transaction {
            val changed =
                update(
                    "UPDATE attempts SET state=?,run_id=?,http_status=?,error_kind=?,ended_at=? WHERE attempt_id=? AND request_id IN (SELECT id FROM requests WHERE installation=?)",
                    state,
                    runId,
                    httpStatus,
                    safeError,
                    now(),
                    attempt,
                    installation,
                )
            if (changed > 0 && state == "accepted")
                update(
                    "UPDATE requests SET confirmed_at=?,confirmed_run_id=? WHERE installation=? AND id=(SELECT request_id FROM attempts WHERE attempt_id=?)",
                    now(),
                    runId,
                    installation,
                    attempt,
                )
        }
    }

    @Synchronized
    fun reconcile(installation: String, requestKey: String, runId: String?) {
        runId?.let { UUID.fromString(it) }
        update(
            "UPDATE requests SET confirmed_at=?,confirmed_run_id=? WHERE installation=? AND request_key=?",
            now(),
            runId,
            installation,
            requestKey,
        )
    }

    @Synchronized
    fun boundary(installation: String): LocalInputBoundary =
        LocalInputBoundary(
            query(
                "SELECT COALESCE(max(id),0) AS id FROM requests WHERE installation=?",
                installation,
            ) {
                it.next()
                it.getLong("id")
            },
            query("SELECT COALESCE(max(id),0) AS id FROM attempts") {
                it.next()
                it.getLong("id")
            },
        )

    @Synchronized
    fun page(
        installation: String,
        agentId: String? = null,
        before: Long = Long.MAX_VALUE,
        boundary: LocalInputBoundary = boundary(installation),
        limit: Int = 30,
    ): List<LocalInput> {
        require(limit in 1..100)
        val args = mutableListOf<Any?>(installation, before, boundary.requests)
        val extra =
            if (agentId != null) {
                args.add(agentId)
                " AND agent_id=?"
            } else ""
        return query(
            "SELECT * FROM requests WHERE installation=? AND id<? AND id<=?$extra ORDER BY id DESC LIMIT $limit",
            *args.toTypedArray(),
        ) { rows ->
            buildList { while (rows.next()) add(read(rows, boundary.attempts)) }
        }
    }

    @Synchronized
    fun get(installation: String, requestKey: String): LocalInput? =
        query(
            "SELECT * FROM requests WHERE installation=? AND request_key=?",
            installation,
            requestKey,
        ) {
            if (it.next()) read(it, Long.MAX_VALUE) else null
        }

    private fun strings(value: String) =
        JSONArray(value).let { a -> (0 until a.length()).map { a.getString(it) } }

    private fun read(row: ResultSet, through: Long): LocalInput {
        val id = row.getLong("id")
        val attempts =
            query("SELECT * FROM attempts WHERE request_id=? AND id<=? ORDER BY id", id, through) {
                a ->
                buildList {
                    while (a.next()) add(
                        InputAttempt(
                            a.getString("attempt_id"),
                            a.getString("started_at"),
                            a.getString("ended_at"),
                            a.getString("state"),
                            a.getObject("http_status")?.let { a.getInt("http_status") },
                            a.getString("error_kind"),
                            a.getString("run_id"),
                        )
                    )
                }
            }
        return LocalInput(
            id,
            row.getString("installation"),
            row.getString("request_key"),
            row.getString("agent_id"),
            row.getString("agent_name"),
            row.getString("thread_id"),
            row.getString("task_id"),
            row.getString("kind"),
            row.getString("text"),
            row.getInt("text_redacted") == 1,
            strings(row.getString("attachments")),
            row.getString("voice_id"),
            strings(row.getString("targets")),
            row.getString("created_at"),
            row.getString("confirmed_at"),
            row.getString("confirmed_run_id"),
            attempts,
        )
    }

    @Synchronized
    fun clear(installation: String, endSession: Boolean = true) {
        if (activeInstallation == installation) {
            bindingEpoch++
            if (endSession) activeInstallation = null
        }
        update("DELETE FROM requests WHERE installation=?", installation)
    }

    @Synchronized
    override fun close() {
        bindingEpoch++
        bindingRequired = true
        activeInstallation = null
        db.close()
    }
}
