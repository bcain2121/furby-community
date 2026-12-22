import crypto from 'node:crypto';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import { stableOperationId } from './access.js';
import { MINION_DELETION_LIMITS } from './minion-deletion-contracts.js';
const digest = (value: unknown) =>
  crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const marks = (ids: readonly string[]) => ids.map(() => '?').join(',');
export function deletionGraph(store: AppStore, ids: string[]) {
  const db = store.db;
  const select = (table: string, field: string, values: string[]) =>
    values.length
      ? (db
          .prepare(`SELECT id FROM ${table} WHERE ${field} IN (${marks(values)}) ORDER BY id`)
          .all(...values) as { id: string }[])
      : [];
  const exists = (table: string) =>
    !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
  const optional = (table: string, field: string, values: string[]) =>
    exists(table) ? select(table, field, values).map((r) => r.id) : [];
  const threads = select('app_threads', 'agent_id', ids).map((r) => r.id);
  const runs = select('app_runs', 'agent_id', ids).map((r) => r.id);
  const tasks = select('app_tasks', 'executor_id', ids).map((r) => r.id);
  const watches = select('app_watches', 'executor_id', ids).map((r) => r.id);
  const schedules = select('app_schedules', 'executor_id', ids).map((r) => r.id);
  const handoffs = optional('app_trigger_handoffs', 'executor_id', ids);
  const memories = select('app_learning', 'agent_id', ids).map((r) => r.id);
  const artifacts = select('app_artifacts', 'agent_id', ids).map((r) => r.id);
  const versions = select('app_artifact_versions', 'artifact_id', artifacts).map((r) => r.id);
  const appearances = select('app_appearance_images', 'agent_id', ids).map((r) => r.id);
  const voices = select('app_voice_jobs', 'agent_id', ids).map((r) => r.id);
  const drafts = optional('app_gmail_drafts', 'agent_id', ids);
  const actions = optional('app_gmail_actions', 'draft_id', drafts);
  const peerWork = optional('app_peer_work', 'recipient_id', ids).concat(
    optional('app_peer_work', 'sender_id', ids),
  );
  const entries = optional('app_environment_entries', 'agent_id', ids);
  const peerContexts = [
    ...new Set(
      optional('app_peer_contexts', 'sender_id', ids).concat(
        optional('app_peer_contexts', 'recipient_id', ids),
      ),
    ),
  ];
  const peerRootIds = [
    ...new Set(
      peerContexts.concat(
        optional('app_peer_roots', 'source_run_id', runs),
        peerWork.length
          ? (
              db
                .prepare(
                  `SELECT DISTINCT root_id FROM app_peer_work WHERE id IN (${marks(peerWork)})`,
                )
                .all(...peerWork) as { root_id: string }[]
            ).map((row) => row.root_id)
          : [],
      ),
    ),
  ];
  const peerSources = peerRootIds.length
    ? [
        ...new Set(
          (
            db
              .prepare(
                `SELECT source_run_id FROM app_peer_roots WHERE id IN (${marks(peerRootIds)})`,
              )
              .all(...peerRootIds) as { source_run_id: string }[]
          ).map((row) => row.source_run_id),
        ),
      ]
    : [];
  // A source/thread pointer is not ownership of a retained identity's immutable artifact.
  const versionEdges = [
    ...(runs.length ? [`v.run_id IN (${marks(runs)})`] : []),
    ...(threads.length ? [`v.thread_id IN (${marks(threads)})`] : []),
  ];
  if (
    versionEdges.length &&
    db
      .prepare(
        `SELECT 1 FROM app_artifact_versions v JOIN app_artifacts a ON a.id=v.artifact_id
    WHERE (${versionEdges.join(' OR ')}) AND a.agent_id NOT IN (${marks(ids)}) LIMIT 1`,
      )
      .get(...runs, ...threads, ...ids)
  )
    throw new AppError(
      409,
      'A retained identity owns a file linked to this Minion. Resolve its ownership before deletion',
    );
  const chatOperations =
    exists('app_integration_chat_operations') && threads.length
      ? (
          db
            .prepare(
              `SELECT operation_id FROM app_integration_chat_operations WHERE thread_id IN (${marks(threads)})`,
            )
            .all(...threads) as { operation_id: string }[]
        ).map((r) => r.operation_id)
      : [];
  const selectors: Record<string, string[]> = {
    agent_id: ids,
    executor_id: ids,
    delegator_id: ids,
    resource_agent_id: ids,
    sender_id: ids,
    recipient_id: ids,
    source_agent_id: ids,
    source_agent: ids,
    thread_id: threads,
    source_thread_id: threads,
    source_thread: threads,
    run_id: runs,
    source_run_id: runs,
    source_run: runs,
    task_id: tasks,
    watch_id: watches,
    schedule_id: schedules,
    handoff_id: handoffs,
    target_artifact_id: artifacts,
    committed_version_id: versions,
    memory_id: memories,
    artifact_id: artifacts,
    version_id: versions,
    voice_id: voices,
    draft_id: drafts,
    action_id: actions,
    work_id: peerWork,
    entry_id: entries,
    actor_key: runs.map((id) => 'run:' + id),
    operation_id: chatOperations,
    context_id: chatOperations,
  };
  // No foreign-key recursion or row deletion: fixed ownership edges select private content,
  // while stable IDs, operation keys, hashes and effect/parent history remain intact.
  const tables = (
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'app_%' ORDER BY name",
      )
      .all() as { name: string }[]
  ).filter(({ name }) => !name.startsWith('app_minion_deletion') && name !== 'app_deleted_minions');
  let rowCount = 0;
  const owned = tables.flatMap(({ name }) => {
    const columns = (db.prepare(`PRAGMA table_info(${name})`).all() as { name: string }[]).map(
      (r) => r.name,
    );
    const scopedSelectors: Record<string, string[]> = {
      ...selectors,
      ...(name === 'app_integration_operations' ? { id: chatOperations } : {}),
    };
    const fields = Object.keys(scopedSelectors).filter(
      (field) => columns.includes(field) && scopedSelectors[field].length,
    );
    if (!fields.length) return [];
    const where = fields
      .map((field) => `${field} IN (${marks(scopedSelectors[field])})`)
      .join(' OR ');
    const args = fields.flatMap((field) => scopedSelectors[field]);
    const rows = db
      .prepare(`SELECT rowid AS _rowid_,* FROM ${name} WHERE ${where} ORDER BY rowid LIMIT ?`)
      .all(...args, MINION_DELETION_LIMITS.rows + 1) as Record<string, any>[];
    rowCount += rows.length;
    if (rowCount > MINION_DELETION_LIMITS.rows)
      throw new AppError(409, 'Minion history exceeds the supported deletion batch limit');
    return rows.length ? [{ name, columns, where, args, rows }] : [];
  });
  const nativePaths = [
    ...new Set(
      [
        ...(runs.length
          ? (
              db
                .prepare(
                  `SELECT attempt_path,snapshot_path FROM app_native_attempts WHERE run_id IN (${marks(runs)})`,
                )
                .all(...runs) as { attempt_path: string; snapshot_path: string }[]
            ).flatMap((row) => [row.attempt_path, row.snapshot_path])
          : []),
        ...(threads.length
          ? (
              db
                .prepare(
                  `SELECT session_path AS path FROM app_threads WHERE id IN (${marks(threads)}) UNION SELECT path FROM app_context_heads WHERE thread_id IN (${marks(threads)})`,
                )
                .all(...threads, ...threads) as { path: string | null }[]
            ).map((row) => row.path)
          : []),
      ].filter((value): value is string => typeof value === 'string' && value.length > 0),
    ),
  ];
  return {
    ids,
    threads,
    runs,
    tasks,
    watches,
    schedules,
    memories,
    artifacts,
    versions,
    appearances,
    voices,
    owned,
    nativePaths,
    drafts,
    actions,
    entries,
    peerRootIds,
    peerSources,
    fingerprint: digest(owned.map((table) => ({ name: table.name, rows: table.rows }))),
    counts: {
      threads: threads.length,
      runs: runs.length,
      tasks: tasks.length,
      checks: watches.length,
      schedules: schedules.length,
      memories: memories.length,
    },
  };
}
export type DeletionGraph = ReturnType<typeof deletionGraph>;
export function assertDeletionIdle(store: AppStore, graph: DeletionGraph) {
  const db = store.db;
  if (
    db
      .prepare(
        "SELECT 1 FROM app_runs WHERE status IN ('queued','running','cancel_requested') LIMIT 1",
      )
      .get()
  )
    throw new AppError(
      409,
      'Stop queued and active work before deleting Minions; then review deletion again',
    );
  if (
    db
      .prepare("SELECT 1 FROM app_work_claims WHERE status='active' AND lease_until>? LIMIT 1")
      .get(store.claims.clock())
  )
    throw new AppError(
      409,
      'A worker is still retiring. Wait for its saved work to finish before deleting Minions',
    );
  if (
    db
      .prepare('SELECT 1 FROM app_watch_lease WHERE holder IS NOT NULL AND expires_at>?')
      .get(Date.now())
  )
    throw new AppError(
      409,
      'A check is currently inspecting its source. Wait for it to finish before deleting Minions',
    );
  // One peer return aggregates all roots from its source. Do not discard an unrelated
  // retained Minion's still-undelivered result merely to delete another participant.
  if (
    graph.peerSources.length &&
    db
      .prepare(
        `SELECT 1 FROM app_peer_roots r LEFT JOIN app_peer_returns p ON p.source_run_id=r.source_run_id
    WHERE r.source_run_id IN (${marks(graph.peerSources)}) AND r.id NOT IN (${marks(graph.peerRootIds)})
    AND (p.source_run_id IS NULL OR p.status IN ('pending','queued')) LIMIT 1`,
      )
      .get(...graph.peerSources, ...graph.peerRootIds)
  )
    throw new AppError(
      409,
      'Another Minion shares an undelivered peer result. Wait for that result to settle before deletion',
    );
  if (
    graph.entries.length &&
    db
      .prepare(
        `SELECT 1 FROM app_environment_grants WHERE entry_id IN (${marks(graph.entries)}) AND status='active' AND agent_id NOT IN (${marks(graph.ids)}) LIMIT 1`,
      )
      .get(...graph.entries, ...graph.ids)
  )
    throw new AppError(
      409,
      'A private Minion key is still shared with a retained identity. Remove that reference before deletion',
    );
  // Owner native coding can reach child workspaces. Refuse any live dispatch instead of guessing
  // that another actor cannot write into a reviewed tree.
  for (const [table, terminal] of [
    ['app_file_effects', ['completed', 'failed', 'cancelled']],
    [
      'app_gmail_actions',
      ['accepted', 'confirmed', 'succeeded', 'sent', 'failed', 'declined', 'cancelled'],
    ],
    ['app_gmail_checks', ['completed', 'failed', 'cancelled']],
    ['app_composio_actions', ['pending', 'succeeded', 'failed', 'declined']],
    ['app_connection_calls', ['completed']],
    ['app_integration_operations', ['succeeded']],
  ] as const)
    if (
      graph.owned
        .find((entry) => entry.name === table)
        ?.rows.some((row) => !(terminal as readonly string[]).includes(row.status))
    )
      throw new AppError(
        409,
        'An external operation is unsettled. Check its saved receipt before deleting Minions',
      );
  if (
    graph.voices.length &&
    db
      .prepare(
        `SELECT 1 FROM app_voice_jobs WHERE id IN (${marks(graph.voices)}) AND status NOT IN ('ready','failed','interrupted','cancelled','admitted') LIMIT 1`,
      )
      .get(...graph.voices)
  )
    throw new AppError(409, 'Finish or cancel this Minion audio input before deletion');
  if (
    graph.versions.length &&
    db
      .prepare(
        `SELECT 1 FROM app_thread_artifact_refs r JOIN app_threads t ON t.id=r.thread_id WHERE r.version_id IN (${marks(graph.versions)}) AND r.status='active' AND t.agent_id NOT IN (${marks(graph.ids)}) LIMIT 1`,
      )
      .get(...graph.versions, ...graph.ids)
  )
    throw new AppError(
      409,
      'A Minion file is still shared with a retained identity. Keep or revoke that shared reference before deletion',
    );
}

const TEXT = new Set([
  'admission_text',
  'admission_error',
  'agent_name',
  'check_reason',
  'label',
  'content',
  'input',
  'output',
  'brief',
  'instruction',
  'instructions',
  'soul',
  'summary',
  'title',
  'transcript',
  'error',
  'reason',
  'body',
  'body_html',
  'body_text',
  'subject',
  'snippet',
  'quote',
  'note',
  'owner_note',
  'query',
  'text',
]);
const JSON_CONTENT = new Set([
  'control_json',
  'decision_json',
  'path_json',
  'payload',
  'fields_json',
  'operation_json',
  'observation_json',
  'analysis_json',
  'candidate_json',
  'record_json',
  'original_json',
  'draft_json',
  'body_json',
  'envelope_json',
  'request_json',
  'content_json',
  'arguments_json',
  'result_json',
  'payload_json',
  'snapshot_json',
  'context_json',
  'data_json',
  'sources_json',
  'proposal_json',
  'memories_json',
  'packet_json',
  'provider_headers_json',
  'agent_json',
  'latest_review_json',
  'review_json',
  'activated_cursor_json',
  'request_json',
  'grant_receipt_json',
  'binding_json',
  'payload_json',
  'result_json',
]);
/** Redact selected private bodies in place; never cascade-delete receipts or Companion messages. */
export function redactDeletedMinions(store: AppStore, graph: DeletionGraph) {
  const db = store.db;
  for (const table of graph.owned) {
    if (
      table.name === 'app_agents' ||
      table.name === 'app_watches' ||
      table.name === 'app_schedules' ||
      table.name === 'app_trigger_handoffs' ||
      table.name === 'app_environment_entries'
    )
      continue;
    // Delivery membership has foreign keys to these content-free source IDs. Tombstone
    // availability suppresses them; retain the source/OS receipt relationship for inspection.
    if (table.name === 'app_attention') continue;
    if (table.name === 'app_context_cache' || table.name === 'app_events') {
      db.prepare(`DELETE FROM ${table.name} WHERE ${table.where}`).run(...table.args);
      continue;
    }
    const fields = table.columns.filter(
      (column) =>
        TEXT.has(column) ||
        JSON_CONTENT.has(column) ||
        column === 'procedure_json' ||
        (table.name === 'app_artifact_versions' && column === 'name'),
    );
    if (!fields.length) continue;
    const assignments = fields.map((column) => `${column}=?`).join(',');
    const values = fields.map((column) =>
      column === 'procedure_json'
        ? null
        : JSON_CONTENT.has(column)
          ? '{}'
          : column === 'name'
            ? 'Deleted file'
            : column === 'title'
              ? 'Deleted Minion work'
              : '',
    );
    db.prepare(`UPDATE ${table.name} SET ${assignments} WHERE ${table.where}`).run(
      ...values,
      ...table.args,
    );
  }
  const by = (table: string, column: string, ids: string[], set: string, ...values: unknown[]) => {
    if (ids.length)
      db.prepare(`UPDATE ${table} SET ${set} WHERE ${column} IN (${marks(ids)})`).run(
        ...values,
        ...ids,
      );
  };
  freezeDeletedMinions(store, graph);
  by(
    'app_environment_entries',
    'id',
    graph.entries,
    "sealed=NULL,status='removed',name='deleted-'||id,label=''",
  );
  by('app_peer_links', 'sender_id', graph.ids, "purpose=''");
  by('app_peer_links', 'recipient_id', graph.ids, "purpose=''");
  by('app_environment_setups', 'agent_id', graph.ids, "purpose='',status='dismissed'");
  by('app_artifact_versions', 'artifact_id', graph.artifacts, "preview='none'");
  by('app_learning', 'id', graph.memories, 'deleted=1,procedure_json=NULL');
  by('app_learning_revisions', 'memory_id', graph.memories, 'deleted=1,procedure_json=NULL');
  by(
    'app_tasks',
    'id',
    graph.tasks,
    'title=?,brief=?',
    'Deleted Minion work',
    'Deleted Minion work',
  );
  by('app_native_attempts', 'run_id', graph.runs, "attempt_path='',snapshot_path=''");
  by('app_context_heads', 'thread_id', graph.threads, "path=''");
  by('app_threads', 'id', graph.threads, 'title=?,session_path=NULL', 'Deleted Minion');
  by(
    'app_chat_questions',
    'agent_id',
    graph.ids,
    "payload=?,selected=COALESCE(selected,'cancelled')",
    JSON.stringify({ title: 'Deleted Minion question', body: '', options: ['Unavailable'] }),
  );

  for (const agent of graph.ids) {
    const watchFields = JSON.stringify({
      title: 'Deleted Minion check',
      executorId: agent,
      operation: 'record',
      source: { account: 'deleted@example.invalid', labelId: 'INBOX', includeBody: false },
      cadenceMinutes: 15,
    });
    db.prepare(
      "UPDATE app_watches SET status='archived',fields_json=?,approved_stamp=NULL,cursor_json=NULL,next_at=NULL,reason='Minion deleted',epoch=epoch+1 WHERE executor_id=?",
    ).run(watchFields, agent);
    const scheduleFields = JSON.stringify({
      title: 'Deleted Minion work',
      brief: 'Deleted Minion work',
      executorId: agent,
      timing: { kind: 'once', at: '2000-01-01T00:00:00Z', timeZone: 'UTC' },
    });
    db.prepare(
      "UPDATE app_schedules SET status='archived',fields_json=?,approved_stamp=NULL,next_at=NULL WHERE executor_id=?",
    ).run(scheduleFields, agent);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_trigger_handoffs'").get()) {
      db.prepare(
        "UPDATE app_trigger_handoffs SET status='archived',title='Deleted Minion work',brief='Deleted Minion work',approved_stamp=NULL,latest_review_json=NULL,activated_cursor_json=NULL,reason=NULL WHERE executor_id=?",
      ).run(agent);
    }
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_owner_tool_operations'").get()) {
      db.prepare('DELETE FROM app_owner_tool_operations WHERE agent_id=?').run(agent);
    }
    db.prepare(
      "UPDATE app_agents SET name='Deleted Minion',purpose='',soul='',instructions='',appearance_json=?,status='archived' WHERE id=?",
    ).run(
      JSON.stringify({ mode: 'character', shape: 'pear', color: '#B5CBB7', face: 'quiet' }),
      agent,
    );
    db.prepare(
      'UPDATE app_run_config SET agent_json=? WHERE run_id IN (SELECT id FROM app_runs WHERE agent_id=?)',
    ).run(JSON.stringify(store.agent(agent, true)), agent);
  }
}

/** Admission fence: policy is disabled atomically before the first physical unlink. */
export function freezeDeletedMinions(store: AppStore, graph: DeletionGraph) {
  const db = store.db;
  const by = (table: string, column: string, values: string[], set: string) => {
    if (
      values.length &&
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)
    )
      db.prepare(`UPDATE ${table} SET ${set} WHERE ${column} IN (${marks(values)})`).run(...values);
  };
  for (const table of [
    'app_access_grants',
    'app_environment_grants',
    'app_extension_grants',
    'app_integration_grants',
  ])
    by(table, 'agent_id', graph.ids, "status='revoked'");
  by('app_environment_grants', 'entry_id', graph.entries, "status='revoked'");
  by('app_access_grants', 'resource_agent_id', graph.ids, "status='revoked'");
  by('app_peer_links', 'sender_id', graph.ids, "status='revoked'");
  by('app_peer_links', 'recipient_id', graph.ids, "status='revoked'");
  by('app_watches', 'executor_id', graph.ids, "status='archived',approved_stamp=NULL,next_at=NULL");
  by(
    'app_schedules',
    'executor_id',
    graph.ids,
    "status='archived',approved_stamp=NULL,next_at=NULL",
  );
  by(
    'app_trigger_handoffs',
    'executor_id',
    graph.ids,
    "status='archived',approved_stamp=NULL,latest_review_json=NULL",
  );
  by(
    'app_task_capability_requests',
    'agent_id',
    graph.ids,
    "status=CASE WHEN status IN ('pending','approved','applying','uncertain','granted','resuming') THEN 'cancelled' ELSE status END",
  );
  by('app_chat_questions', 'agent_id', graph.ids, "selected=COALESCE(selected,'cancelled')");
  by(
    'app_coordination',
    'task_id',
    graph.tasks,
    "status=CASE WHEN status IN ('pending','queued','waiting','asked') THEN 'cancelled' ELSE status END",
  );
  // Retire only the cooperation graphs that contain a deleted participant. Keep other
  // identities' saved messages/replies/returned summaries; prevent any later continuation.
  by(
    'app_peer_roots',
    'id',
    graph.peerRootIds,
    "status=CASE WHEN status='active' THEN 'cancelled' ELSE status END",
  );
  by(
    'app_peer_work',
    'root_id',
    graph.peerRootIds,
    "status=CASE WHEN status IN ('queued','running','waiting','reply_blocked','cancel_requested') THEN 'cancelled' ELSE status END",
  );
  for (const source of graph.peerSources) {
    const at = new Date(store.claims.clock()).toISOString();
    if (graph.runs.includes(source))
      db.prepare(
        'INSERT OR IGNORE INTO app_peer_source_stops(source_run_id,created_at) VALUES(?,?)',
      ).run(source, at);
    db.prepare(
      "UPDATE app_peer_returns SET status='cancelled' WHERE source_run_id=? AND status IN ('pending','queued')",
    ).run(source);
    // This canonical cancelled receipt also fences sweep when the source run itself was deleted.
    const payload = { peerSourceRunId: source, outcomes: [] };
    db.prepare(
      `INSERT OR IGNORE INTO app_peer_returns(source_run_id,request_key,payload_json,payload_hash,status,created_at)
      VALUES(?,?,?,?,'cancelled',?)`,
    ).run(
      source,
      stableOperationId('peer-return:' + source),
      JSON.stringify(payload),
      digest(payload),
      at,
    );
  }
  by('app_watch_analysis', 'run_id', graph.runs, "settled=1,status='withheld'");
  by('app_thread_artifact_refs', 'thread_id', graph.threads, "status='revoked'");
  by('app_gmail_drafts', 'id', graph.drafts, "status='deleted'");
  by(
    'app_composio_actions',
    'source_agent',
    graph.ids,
    "status=CASE WHEN status='pending' THEN 'declined' ELSE status END",
  );
}
