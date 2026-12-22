package app.furby.android

import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import java.io.File
import java.security.MessageDigest
import java.time.Instant
import java.util.UUID
import kotlinx.coroutines.*
import org.json.JSONArray
import org.json.JSONObject

/**
 * App-private, non-backed-up owner send attempts. It never receives protected form values or
 * callback inputs.
 */
class InputJournal(context: Context, directory: File = context.noBackupFilesDir) : AutoCloseable {
    companion object {
        private val processInstance = UUID.randomUUID().toString()
        const val MAX_REQUESTS = 10000
        const val MAX_ATTEMPTS = 50000
    }

    private val root =
        File(directory, "owner-input-journal").apply {
            mkdirs()
            require(!java.nio.file.Files.isSymbolicLink(toPath()))
        }
    private var activeInstallation: String? = null
    private var bindingRequired = false
    private var bindingEpoch = 0L
    private val helper =
        object : SQLiteOpenHelper(context, File(root, "history.sqlite").absolutePath, null, 3) {
            override fun onConfigure(db: SQLiteDatabase) {
                db.setForeignKeyConstraintsEnabled(true)
            }

            override fun onCreate(db: SQLiteDatabase) {
                db.execSQL(
                    "CREATE TABLE requests(id INTEGER PRIMARY KEY AUTOINCREMENT,installation TEXT NOT NULL,request_key TEXT NOT NULL,agent_id TEXT NOT NULL,agent_name TEXT NOT NULL,thread_id TEXT NOT NULL,kind TEXT NOT NULL,text TEXT NOT NULL,text_redacted INTEGER NOT NULL,payload_hash TEXT NOT NULL,attachments TEXT NOT NULL,voice_id TEXT,targets TEXT NOT NULL,created_at TEXT NOT NULL,confirmed_at TEXT,confirmed_run_id TEXT,task_id TEXT,UNIQUE(installation,request_key))"
                )
                db.execSQL(
                    "CREATE TABLE attempts(id INTEGER PRIMARY KEY AUTOINCREMENT,attempt_id TEXT NOT NULL UNIQUE,request_id INTEGER NOT NULL REFERENCES requests(id) ON DELETE CASCADE,process_instance TEXT NOT NULL,started_at TEXT NOT NULL,ended_at TEXT,state TEXT NOT NULL,http_status INTEGER,error_kind TEXT,run_id TEXT)"
                )
                db.execSQL("CREATE INDEX request_scope ON requests(installation,agent_id,id)")
                db.execSQL("CREATE INDEX attempt_request ON attempts(request_id,id)")
            }

            override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
                require(oldVersion in 1..2 && newVersion == 3) {
                    "Unsupported debug journal version; export its records before upgrading"
                }
                if (oldVersion == 1) {
                    db.execSQL("ALTER TABLE requests ADD COLUMN confirmed_at TEXT")
                    db.execSQL("ALTER TABLE requests ADD COLUMN confirmed_run_id TEXT")
                }
                db.execSQL("ALTER TABLE requests ADD COLUMN task_id TEXT")
            }

            override fun onOpen(db: SQLiteDatabase) {
                if (!db.isReadOnly)
                    db.execSQL(
                        "UPDATE attempts SET state='unconfirmed',error_kind='process-restart' WHERE state='started' AND process_instance!=?",
                        arrayOf(processInstance),
                    )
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
            "This installation no longer has a phone journal session"
        }
        (attachments + targets + listOfNotNull(voiceId, taskId)).forEach {
            require(UUID.fromString(it).toString() == it)
        }
        val db = helper.writableDatabase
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
        db.beginTransaction()
        try {
            var request: Long? = null
            db.rawQuery(
                    "SELECT id,payload_hash FROM requests WHERE installation=? AND request_key=?",
                    arrayOf(installation, requestKey),
                )
                .use { c ->
                    if (c.moveToFirst()) {
                        require(c.getString(1) == hash) {
                            "This send key belongs to a different recorded input"
                        }
                        request = c.getLong(0)
                    }
                }
            require(count(db, "attempts") < MAX_ATTEMPTS) {
                "Phone attempt history is full. Export or clear it before sending."
            }
            if (request == null) {
                require(count(db, "requests") < MAX_REQUESTS) {
                    "Phone input history is full. Export or clear it before sending."
                }
                val cleaned = redactDebugText(text)
                request =
                    db.insertOrThrow(
                        "requests",
                        null,
                        ContentValues().apply {
                            put("installation", installation)
                            put("request_key", requestKey)
                            put("agent_id", agentId)
                            put("agent_name", agentName)
                            put("thread_id", threadId)
                            put("kind", kind)
                            put("text", cleaned)
                            put("text_redacted", if (cleaned != text) 1 else 0)
                            put("payload_hash", hash)
                            put("attachments", JSONArray(attachments).toString())
                            put("voice_id", voiceId)
                            put("targets", JSONArray(targets).toString())
                            put("created_at", now())
                            put("task_id", taskId)
                        },
                    )
            }
            val attempt = UUID.randomUUID().toString()
            db.insertOrThrow(
                "attempts",
                null,
                ContentValues().apply {
                    put("attempt_id", attempt)
                    put("request_id", request)
                    put("process_instance", processInstance)
                    put("started_at", now())
                    put("state", "started")
                },
            )
            db.setTransactionSuccessful()
            return attempt
        } finally {
            db.endTransaction()
        }
    }

    private fun count(db: SQLiteDatabase, table: String) =
        db.rawQuery("SELECT count(*) FROM $table", null).use {
            it.moveToFirst()
            it.getLong(0)
        }

    /** UPDATE only: a late response cannot recreate records cleared on unpair/revocation. */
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
        val db = helper.writableDatabase
        db.beginTransaction()
        try {
            val changed =
                db.update(
                    "attempts",
                    ContentValues().apply {
                        put("state", state)
                        put("run_id", runId)
                        put("http_status", httpStatus)
                        put("error_kind", safeError)
                        put("ended_at", now())
                    },
                    "attempt_id=? AND request_id IN (SELECT id FROM requests WHERE installation=?)",
                    arrayOf(attempt, installation),
                )
            if (changed > 0 && state == "accepted")
                db.execSQL(
                    "UPDATE requests SET confirmed_at=?,confirmed_run_id=? WHERE installation=? AND id=(SELECT request_id FROM attempts WHERE attempt_id=?)",
                    arrayOf(now(), runId, installation, attempt),
                )
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    /**
     * A later canonical receipt proves request acceptance, not which earlier transport attempt
     * arrived.
     */
    @Synchronized
    fun reconcile(installation: String, requestKey: String, runId: String?) {
        runId?.let { UUID.fromString(it) }
        helper.writableDatabase.execSQL(
            "UPDATE requests SET confirmed_at=?,confirmed_run_id=? WHERE installation=? AND request_key=?",
            arrayOf(now(), runId, installation, requestKey),
        )
    }

    @Synchronized
    fun boundary(installation: String): LocalInputBoundary {
        val db = helper.readableDatabase
        val requests =
            db.rawQuery(
                    "SELECT COALESCE(max(id),0) FROM requests WHERE installation=?",
                    arrayOf(installation),
                )
                .use {
                    it.moveToFirst()
                    it.getLong(0)
                }
        val attempts =
            db.rawQuery("SELECT COALESCE(max(id),0) FROM attempts", null).use {
                it.moveToFirst()
                it.getLong(0)
            }
        return LocalInputBoundary(requests, attempts)
    }

    @Synchronized
    fun page(
        installation: String,
        agentId: String? = null,
        before: Long = Long.MAX_VALUE,
        boundary: LocalInputBoundary = boundary(installation),
        limit: Int = 30,
    ): List<LocalInput> {
        require(limit in 1..100)
        val db = helper.readableDatabase
        val args = mutableListOf(installation, before.toString(), boundary.requests.toString())
        val extra =
            if (agentId != null) {
                args.add(agentId)
                " AND agent_id=?"
            } else ""
        return db.rawQuery(
                "SELECT * FROM requests WHERE installation=? AND id<? AND id<=?$extra ORDER BY id DESC LIMIT $limit",
                args.toTypedArray(),
            )
            .use { c -> buildList { while (c.moveToNext()) add(read(db, c, boundary.attempts)) } }
    }

    @Synchronized
    fun get(installation: String, requestKey: String): LocalInput? {
        val db = helper.readableDatabase
        return db.rawQuery(
                "SELECT * FROM requests WHERE installation=? AND request_key=?",
                arrayOf(installation, requestKey),
            )
            .use { c -> if (c.moveToFirst()) read(db, c, Long.MAX_VALUE) else null }
    }

    private fun strings(value: String) =
        JSONArray(value).let { a -> (0 until a.length()).map { a.getString(it) } }

    private fun read(db: SQLiteDatabase, c: Cursor, through: Long): LocalInput {
        fun text(name: String) = c.getString(c.getColumnIndexOrThrow(name))
        fun optional(name: String) =
            c.getColumnIndexOrThrow(name).let { if (c.isNull(it)) null else c.getString(it) }
        val row = c.getLong(c.getColumnIndexOrThrow("id"))
        val attempts =
            db.rawQuery(
                    "SELECT * FROM attempts WHERE request_id=? AND id<=? ORDER BY id",
                    arrayOf(row.toString(), through.toString()),
                )
                .use { a ->
                    buildList {
                        while (a.moveToNext()) {
                            fun field(name: String) = a.getString(a.getColumnIndexOrThrow(name))
                            fun nullable(name: String) =
                                a.getColumnIndexOrThrow(name).let {
                                    if (a.isNull(it)) null else a.getString(it)
                                }
                            add(
                                InputAttempt(
                                    field("attempt_id"),
                                    field("started_at"),
                                    nullable("ended_at"),
                                    field("state"),
                                    nullable("http_status")?.toInt(),
                                    nullable("error_kind"),
                                    nullable("run_id"),
                                )
                            )
                        }
                    }
                }
        return LocalInput(
            row,
            text("installation"),
            text("request_key"),
            text("agent_id"),
            text("agent_name"),
            text("thread_id"),
            optional("task_id"),
            text("kind"),
            text("text"),
            c.getInt(c.getColumnIndexOrThrow("text_redacted")) == 1,
            strings(text("attachments")),
            optional("voice_id"),
            strings(text("targets")),
            text("created_at"),
            optional("confirmed_at"),
            optional("confirmed_run_id"),
            attempts,
        )
    }

    @Synchronized
    fun clear(installation: String, endSession: Boolean = true) {
        if (activeInstallation == installation) {
            bindingEpoch++
            if (endSession) activeInstallation = null
        }
        helper.writableDatabase.delete("requests", "installation=?", arrayOf(installation))
    }

    @Synchronized
    override fun close() {
        bindingEpoch++
        bindingRequired = true
        activeInstallation = null
        helper.close()
    }
}
