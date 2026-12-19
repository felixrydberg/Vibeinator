-- Disposable populated fixture using v147 DDL copied from the repository's migrated legacy schema.
CREATE TABLE "effect_sql_migrations" (
  migration_id integer PRIMARY KEY NOT NULL,
  created_at datetime NOT NULL DEFAULT current_timestamp,
  name VARCHAR(255) NOT NULL
);

CREATE TABLE projection_projects (
      project_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL DEFAULT 'project',
      title TEXT NOT NULL,
      workspace_root TEXT NOT NULL,
      scripts_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    , default_model_selection_json TEXT, is_pinned INTEGER NOT NULL DEFAULT 0, space_id TEXT, additional_folders_json TEXT NOT NULL DEFAULT '[]');

CREATE TABLE projection_threads (
      thread_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      branch TEXT,
      worktree_path TEXT,
      latest_turn_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    , runtime_mode TEXT NOT NULL DEFAULT 'full-access', interaction_mode TEXT NOT NULL DEFAULT 'default', model_selection_json TEXT, handoff_json TEXT, env_mode TEXT NOT NULL DEFAULT 'local', fork_source_thread_id TEXT, associated_worktree_path TEXT, associated_worktree_branch TEXT, associated_worktree_ref TEXT, archived_at TEXT, parent_thread_id TEXT, subagent_agent_id TEXT, subagent_nickname TEXT, subagent_role TEXT, latest_user_message_at TEXT, pending_approval_count INTEGER NOT NULL DEFAULT 0, pending_user_input_count INTEGER NOT NULL DEFAULT 0, has_actionable_proposed_plan INTEGER NOT NULL DEFAULT 0, last_known_pr_json TEXT, create_branch_flow_completed INTEGER NOT NULL DEFAULT 0, sidechat_source_thread_id TEXT, is_pinned INTEGER NOT NULL DEFAULT 0, pinned_messages_json TEXT, notes TEXT, creation_source TEXT, source_thread_id TEXT, source_turn_id TEXT, gateway_operation_id TEXT, gateway_operation_index INTEGER, working_directory TEXT, settled_at TEXT, goal TEXT, goal_started_at TEXT, goal_paused_at TEXT, goal_achievements_json TEXT, sidechat_last_activity_at TEXT, sidechat_expired_at TEXT, claude_cache_review_json TEXT, latest_human_message_at TEXT, sidechat_context_json TEXT, snoozed_until TEXT, snooze_reminder_at TEXT, fork_source_message_id TEXT, usage_limit_recovery_source_json TEXT, usage_limit_recovery_json TEXT, usage_limit_recovery_cancelled_at TEXT, usage_limit_recovery_cancelled_turn_id TEXT, usage_limit_recovery_last_reset_at TEXT);

CREATE TABLE "projection_thread_messages" (
      message_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      turn_id TEXT,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      is_streaming INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      attachments_json TEXT,
      source TEXT NOT NULL DEFAULT 'native',
      skills_json TEXT,
      mentions_json TEXT,
      dispatch_mode TEXT,
      dispatch_origin TEXT, sequence INTEGER, text_event_sequence INTEGER NOT NULL DEFAULT 0, text_json TEXT, starts_new_turn INTEGER, async_user_input_json TEXT,
      PRIMARY KEY (thread_id, message_id)
    );

CREATE TABLE projection_turns (
      row_id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL,
      turn_id TEXT,
      pending_message_id TEXT,
      assistant_message_id TEXT,
      state TEXT NOT NULL,
      requested_at TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      checkpoint_turn_count INTEGER,
      checkpoint_ref TEXT,
      checkpoint_status TEXT,
      checkpoint_files_json TEXT NOT NULL, source_proposed_plan_thread_id TEXT, source_proposed_plan_id TEXT, started_without_git_workspace INTEGER NOT NULL DEFAULT 0,
      UNIQUE (thread_id, turn_id),
      UNIQUE (thread_id, checkpoint_turn_count)
    );

CREATE TABLE projection_thread_sessions (
      thread_id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      provider_name TEXT,
      provider_session_id TEXT,
      provider_thread_id TEXT,
      active_turn_id TEXT,
      last_error TEXT,
      updated_at TEXT NOT NULL
    , runtime_mode TEXT NOT NULL DEFAULT 'full-access', last_activity_at TEXT, last_progress_at TEXT, provider_instance_id TEXT);

CREATE TABLE provider_session_runtime (
      thread_id TEXT PRIMARY KEY,
      provider_name TEXT NOT NULL,
      adapter_key TEXT NOT NULL,
      runtime_mode TEXT NOT NULL DEFAULT 'full-access',
      status TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      resume_cursor_json TEXT,
      runtime_payload_json TEXT
    , lifecycle_generation TEXT NOT NULL DEFAULT 'legacy', provider_instance_id TEXT);

CREATE TABLE orchestration_events (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      aggregate_kind TEXT NOT NULL,
      stream_id TEXT NOT NULL,
      stream_version INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      command_id TEXT,
      causation_event_id TEXT,
      correlation_id TEXT,
      actor_kind TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      metadata_json TEXT NOT NULL
    );

CREATE TABLE orchestration_consumer_state (
      consumer_name TEXT PRIMARY KEY,
      last_acked_sequence INTEGER NOT NULL CHECK (last_acked_sequence >= 0),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

CREATE TABLE orchestration_event_deliveries (
      consumer_name TEXT NOT NULL,
      event_sequence INTEGER NOT NULL,
      thread_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK (
        state IN ('inflight', 'retry', 'succeeded', 'dead', 'uncertain')
      ),
      claim_owner TEXT,
      claimed_at TEXT,
      claim_expires_at TEXT,
      attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
      last_error TEXT,
      completed_at TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (consumer_name, event_sequence),
      FOREIGN KEY (consumer_name)
        REFERENCES orchestration_consumer_state(consumer_name)
        ON DELETE CASCADE
    );

CREATE TABLE provider_delivery_reconciliations (
      reconciliation_id TEXT PRIMARY KEY,
      consumer_name TEXT NOT NULL,
      event_sequence INTEGER NOT NULL,
      thread_id TEXT NOT NULL,
      previous_state TEXT NOT NULL CHECK (previous_state IN ('dead', 'uncertain')),
      outcome TEXT NOT NULL CHECK (outcome IN ('accepted', 'safe_retry', 'abandon')),
      reconciled_by TEXT NOT NULL,
      note TEXT,
      reconciled_at TEXT NOT NULL,
      FOREIGN KEY (consumer_name, event_sequence)
        REFERENCES orchestration_event_deliveries(consumer_name, event_sequence)
        ON DELETE CASCADE
    );

CREATE TABLE provider_runtime_events (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      thread_id TEXT NOT NULL,
      turn_id TEXT,
      lifecycle_generation TEXT,
      event_type TEXT NOT NULL,
      event_json TEXT NOT NULL
        CHECK (length(CAST(event_json AS BLOB)) <= 2097152),
      persisted_at TEXT NOT NULL
    );

CREATE TABLE message_text_chunks (
      thread_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      event_sequence INTEGER NOT NULL,
      segment_sequence INTEGER,
      text_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (thread_id, message_id, event_sequence),
      FOREIGN KEY (thread_id, message_id)
        REFERENCES projection_thread_messages(thread_id, message_id) ON DELETE CASCADE
    ) WITHOUT ROWID
  ;

CREATE TABLE durable_payloads (
    payload_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    payload_key TEXT NOT NULL,
    encoding TEXT NOT NULL CHECK (encoding IN ('utf8-text', 'utf8-json')),
    byte_length INTEGER NOT NULL CHECK (byte_length >= 0),
    chunk_count INTEGER NOT NULL CHECK (chunk_count > 0),
    sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
    UNIQUE (project_id, thread_id, payload_key),
    UNIQUE (project_id, thread_id, payload_id)
  );

CREATE TABLE durable_payload_chunks (
    payload_id TEXT NOT NULL REFERENCES durable_payloads(payload_id) ON DELETE CASCADE,
    chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
    byte_offset INTEGER NOT NULL CHECK (byte_offset >= 0),
    byte_length INTEGER NOT NULL CHECK (byte_length >= 0),
    sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
    bytes BLOB NOT NULL CHECK (typeof(bytes) = 'blob' AND length(bytes) = byte_length),
    PRIMARY KEY (payload_id, chunk_index)
  ) WITHOUT ROWID;

CREATE TABLE native_captures (
    capture_sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    capture_id TEXT NOT NULL UNIQUE,
    project_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    provider_instance_id TEXT NOT NULL,
    runtime_session_id TEXT NOT NULL,
    lifecycle_generation TEXT NOT NULL,
    ingress_ordinal INTEGER NOT NULL CHECK (ingress_ordinal > 0),
    fingerprint TEXT NOT NULL,
    metadata_json TEXT NOT NULL CHECK (json_valid(metadata_json)),
    payload_id TEXT,
    committed_at TEXT NOT NULL,
    UNIQUE (project_id, thread_id, provider, provider_instance_id, runtime_session_id, lifecycle_generation, ingress_ordinal),
    FOREIGN KEY (project_id, thread_id, payload_id)
      REFERENCES durable_payloads(project_id, thread_id, payload_id) ON DELETE RESTRICT,
    CHECK ((json_extract(metadata_json, '$.disposition') = 'retained' AND payload_id IS NOT NULL)
      OR (json_extract(metadata_json, '$.disposition') = 'excluded' AND payload_id IS NULL))
  );

CREATE TABLE summary_scopes (
    scope_key TEXT PRIMARY KEY, project_id TEXT NOT NULL, thread_id TEXT,
    workspace_root TEXT NOT NULL, epoch INTEGER NOT NULL DEFAULT 1 CHECK (epoch > 0),
    head_revision_id TEXT, last_invalidation_sequence INTEGER NOT NULL DEFAULT 0
  );

CREATE TABLE summary_revisions (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, revision_id TEXT NOT NULL UNIQUE,
    scope_key TEXT NOT NULL REFERENCES summary_scopes(scope_key), epoch INTEGER NOT NULL,
    revision INTEGER NOT NULL, record_json TEXT NOT NULL CHECK (json_valid(record_json)),
    UNIQUE(scope_key, epoch, revision)
  );

CREATE TABLE handoff_packets (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, packet_id TEXT NOT NULL UNIQUE,
    project_id TEXT NOT NULL, thread_id TEXT NOT NULL, event_sequence INTEGER NOT NULL,
    command_id TEXT NOT NULL, attempt INTEGER NOT NULL CHECK (attempt > 0),
    provider TEXT NOT NULL, provider_instance_id TEXT NOT NULL, lifecycle_generation TEXT NOT NULL,
    reason TEXT NOT NULL CHECK (reason IN ('handoff', 'recovery')),
    record_json TEXT NOT NULL CHECK (json_valid(record_json)),
    prepared_json TEXT NOT NULL CHECK (json_valid(prepared_json))
  );

CREATE TABLE handoff_outcomes (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    packet_id TEXT NOT NULL REFERENCES handoff_packets(packet_id) ON DELETE CASCADE,
    outcome TEXT NOT NULL CHECK (outcome IN ('accepted', 'failed', 'uncertain')),
    occurred_at TEXT NOT NULL, UNIQUE(packet_id, outcome)
  );

CREATE TABLE profile_stats_claude_legacy_usage (
      thread_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      tokens INTEGER NOT NULL CHECK(tokens >= 0),
      PRIMARY KEY (thread_id, turn_id)
    ) WITHOUT ROWID
  ;

PRAGMA foreign_keys=ON;
BEGIN;
INSERT INTO effect_sql_migrations(migration_id,name) VALUES (1,'Initial');
INSERT INTO effect_sql_migrations(migration_id,name) VALUES (141,'NativeArchive');
INSERT INTO effect_sql_migrations(migration_id,name) VALUES (147,'RetentionClassification');
INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at) VALUES ('project-live','Synthetic migration project','/synthetic/project','[]','2026-12-15T12:00:00.000Z','2026-12-15T12:00:00.000Z');
INSERT INTO projection_threads(thread_id,project_id,title,created_at,updated_at,goal,goal_started_at) VALUES ('task-live','project-live','Synthetic streaming task','2026-12-15T12:00:00.000Z','2026-12-15T12:00:00.000Z','Keep this objective intact','2026-12-15T12:00:00.000Z');
INSERT INTO projection_threads(thread_id,project_id,title,created_at,updated_at,goal,deleted_at) VALUES ('task-deleted','project-live','Deleted task','2026-12-15T12:00:00.000Z','2026-12-15T12:00:00.000Z','must not import','2026-12-15T12:00:00.000Z');
INSERT INTO projection_thread_messages(message_id,thread_id,turn_id,role,text,is_streaming,created_at,updated_at,sequence,text_event_sequence,text_json) VALUES ('message-user','task-live','turn-native','user','',0,'2026-12-15T12:00:00.000Z','2026-12-15T12:00:00.000Z',1,4,'"prefix "');
INSERT INTO projection_thread_messages(message_id,thread_id,turn_id,role,text,is_streaming,created_at,updated_at,sequence,text_event_sequence) VALUES ('message-assistant','task-live','turn-native','assistant','Provider answer',0,'2026-12-15T12:00:00.000Z','2026-12-15T12:00:00.000Z',2,4);
INSERT INTO projection_thread_messages(message_id,thread_id,turn_id,role,text,is_streaming,created_at,updated_at,sequence,text_event_sequence) VALUES ('message-deleted','task-deleted',NULL,'user','deleted text',0,'2026-12-15T12:00:00.000Z','2026-12-15T12:00:00.000Z',1,1);
INSERT INTO projection_turns(thread_id,turn_id,pending_message_id,assistant_message_id,state,requested_at,started_at,completed_at,checkpoint_files_json) VALUES ('task-live','turn-native','message-user','message-assistant','completed','2026-12-15T12:00:00.000Z','2026-12-15T12:00:00.000Z','2026-12-15T12:00:00.000Z','[]');
INSERT INTO projection_thread_sessions(thread_id,status,provider_name,provider_session_id,provider_thread_id,updated_at) VALUES ('task-live','stopped','codex','native-session-old','native-thread-old','2026-12-15T12:00:00.000Z');
INSERT INTO provider_session_runtime(thread_id,provider_name,adapter_key,status,last_seen_at,resume_cursor_json,runtime_payload_json) VALUES ('task-live','codex','codex','stopped','2026-12-15T12:00:00.000Z','{"threadId":"native-session-old"}','{"authToken":"never import"}');
INSERT INTO orchestration_events(sequence,event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,payload_json,metadata_json) VALUES (1,'event-completed','thread','task-live',1,'thread.message-sent','2026-12-15T12:00:00.000Z','user','{"threadId":"task-live","turnId":"turn-native"}','{}');
INSERT INTO orchestration_events(sequence,event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,payload_json,metadata_json) VALUES (2,'event-pending','thread','task-live',2,'provider.command-requested','2026-12-15T12:00:00.000Z','system','{"threadId":"task-live","turnId":"turn-uncertain","prompt":"must never replay"}','{}');
INSERT INTO orchestration_events(sequence,event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,payload_json,metadata_json) VALUES (3,'event-project','project','project-live',1,'project.kickoff','2026-12-15T12:00:00.000Z','user','{"objective":"project kickoff context"}','{}');
INSERT INTO orchestration_consumer_state(consumer_name,last_acked_sequence,created_at,updated_at) VALUES ('provider-command-reactor.v1',1,'2026-12-15T12:00:00.000Z','2026-12-15T12:00:00.000Z');
INSERT INTO orchestration_event_deliveries(consumer_name,event_sequence,thread_id,state,attempt_count,updated_at) VALUES ('provider-command-reactor.v1',2,'task-live','uncertain',1,'2026-12-15T12:00:00.000Z');
INSERT INTO provider_runtime_events(event_id,thread_id,turn_id,lifecycle_generation,event_type,event_json,persisted_at) VALUES ('runtime-event-1','task-live','turn-native','gen-1','assistant.delta','{"text":"native runtime output","apiToken":"must not import"}','2026-12-15T12:00:00.000Z');
INSERT INTO message_text_chunks(thread_id,message_id,event_sequence,segment_sequence,text_json,updated_at) VALUES ('task-live','message-user',2,1,'"\ud83e"','2026-12-15T12:00:00.000Z');
INSERT INTO message_text_chunks(thread_id,message_id,event_sequence,segment_sequence,text_json,updated_at) VALUES ('task-live','message-user',3,1,'"\udd80"','2026-12-15T12:00:00.000Z');
INSERT INTO message_text_chunks(thread_id,message_id,event_sequence,segment_sequence,text_json,updated_at) VALUES ('task-live','message-user',4,1,'" suffix remains searchable"','2026-12-15T12:00:00.000Z');
INSERT INTO durable_payloads(payload_id,project_id,thread_id,payload_key,encoding,byte_length,chunk_count,sha256) VALUES ('payload-1','project-live','task-live','capture-1','utf8-text',19,1,'2b4e3dc99d2358d679df4b5e81ed4d0b62e8b0c36729112b9ebdde951e971603');
INSERT INTO durable_payload_chunks(payload_id,chunk_index,byte_offset,byte_length,sha256,bytes) VALUES ('payload-1',0,0,19,'2b4e3dc99d2358d679df4b5e81ed4d0b62e8b0c36729112b9ebdde951e971603',X'6e6174697665206669787475726520f09fa680');
INSERT INTO native_captures(capture_id,project_id,thread_id,provider,provider_instance_id,runtime_session_id,lifecycle_generation,ingress_ordinal,fingerprint,metadata_json,payload_id,committed_at) VALUES ('capture-1','project-live','task-live','codex','instance-1','native-session-old','gen-1',1,'fingerprint-1','{"disposition":"retained","eventType":"assistant.delta"}','payload-1','2026-12-15T12:00:00.000Z');
INSERT INTO summary_scopes(scope_key,project_id,thread_id,workspace_root,epoch,head_revision_id,last_invalidation_sequence) VALUES ('project-summary','project-live',NULL,'/synthetic/project',2,'summary-project-epoch-2',2);
INSERT INTO summary_revisions(revision_id,scope_key,epoch,revision,record_json) VALUES ('summary-project-1','project-summary',1,1,'{"schemaVersion":1,"revisionId":"summary-project-1","scope":{"kind":"project","projectId":"project-live"},"revision":1,"previousRevisionId":null,"text":"Project context from the legacy summary.","sources":[],"processedThrough":{"orchestrationSequence":2,"captureSequence":1},"generation":null,"createdAt":"2026-12-15T12:00:00.000Z"}');
INSERT INTO summary_revisions(revision_id,scope_key,epoch,revision,record_json) VALUES ('summary-project-epoch-2','project-summary',2,1,'{"schemaVersion":1,"revisionId":"summary-project-epoch-2","scope":{"kind":"project","projectId":"project-live"},"revision":1,"previousRevisionId":null,"text":"Current project context from a later epoch.","sources":[],"processedThrough":{"orchestrationSequence":2,"captureSequence":1},"generation":null,"createdAt":"2026-12-15T12:00:00.000Z"}');
INSERT INTO handoff_packets(packet_id,project_id,thread_id,event_sequence,command_id,attempt,provider,provider_instance_id,lifecycle_generation,reason,record_json,prepared_json) VALUES ('handoff-1','project-live','task-live',1,'command-1',1,'claude','instance-claude','gen-2','handoff','{"schemaVersion":1,"packetId":"handoff-1","projectId":"project-live","threadId":"task-live","sourceWatermark":{"orchestrationSequence":1,"captureSequence":1},"targetModel":"model-fixture","contextText":"bounded handoff context","createdAt":"2026-12-15T12:00:00.000Z"}','{"status":"ready","contextText":"bounded handoff context"}');
INSERT INTO handoff_outcomes(packet_id,outcome,occurred_at) VALUES ('handoff-1','accepted','2026-12-15T12:00:00.000Z');
INSERT INTO profile_stats_claude_legacy_usage(thread_id,turn_id,tokens) VALUES ('task-live','turn-native',42);
COMMIT;
