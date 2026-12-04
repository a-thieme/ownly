// Written as AGENTS.md at the root of every diagnostics archive.
export const DIAG_AGENTS_MD = `# Ownly workspace diagnostics archive

Format \`ownly-workspace-diagnostics\`, version in \`manifest.json\` (\`format_version\`).
Produced by "Download workspace diagnostics" (browser) or the headless exporter.
Everything was read from local storage read-only; nothing was published, uploaded or edited.

## Files
- \`manifest.json\` - format/version, capture summary, \`not_captured\` list, read \`errors\`, sha256 of every other file.
- \`context.json\` - build version, runtime (browser UA or Node version), NDN connection state, running-workspace identity.
- \`workspace.json\` - allow-listed workspace stats (key material reduced to \`has_*\` booleans), project list decoded
  from the stored root \`proj\` doc, and one record per local project database (\`db_key\`).
- \`documents.jsonl\` - one row per (database, document): stored update counts/bytes/row ids/utimes, merged replay
  result, in-memory snapshot (if the doc was loaded), fs_sync row, role and file path metadata.
- \`yjs/<db_key>/updates.jsonl\` - every stored Yjs update row, base64 (\`update_b64\`), encoding \`yjs-update-v2\`, ordered by \`row_id\`.
- \`yjs/<db_key>/<doc_key>.stored-merged.v2.bin\` - \`Y.mergeUpdatesV2\` of the stored rows.
- \`yjs/<db_key>/<doc_key>.in-memory.v2.bin\` - \`Y.encodeStateAsUpdateV2\` of the loaded in-memory doc (only if loaded).
- \`sync/svs-state.json\` - per SVS group: persisted ALO InstanceState decoded (instance name, bootstrap time, state vector),
  runtime prefixes and publisher names when loaded; boot-sync state; packet-store names summary.
- \`sync/<db_key>.svs-state.tlv\`, \`sync/boot-state.tlv\` - raw persisted TLV for exact re-decoding.
- \`sync/stored-packet-names.jsonl\`, \`sync/history-outbox.jsonl\` - browser only: names (never contents) of locally stored
  packets whose name contains the workspace name, and pending history-log outbox rows.
- \`events.jsonl\` - bounded ring of structured events recorded by explicit hooks since page/process start.

## Join keys
- \`db_key\` (e.g. \`db-001\`) joins workspace.json databases, documents.jsonl, svs-state.json and \`yjs/<db_key>/\`.
- \`doc_key\` is local to a db_key; \`doc_uuid\` is the real Yjs document id. \`project\` is \`root\` or the project uuid.
- Untrusted identifiers (project/file names, uuids) appear only as JSON values, never as archive paths.
- Events: \`group\` is the SVS group name (\`<workspace>/<project uuid|root>\`); \`publisher\`, \`boot_time\`, \`seq_num\`
  identify an ALO publication exactly and match persisted state-vector entries (\`publisher\`, \`bootstrap_time\`, \`seq_no\`).
  \`data_name\` is the exact fetched Data/object name reported by ndnd (\`status.Name()\` / \`SvsPub.DataName\`); it is
  absent, never reconstructed, when ndnd did not provide one. For publications unpacked from a snapshot the snapshot
  object name is \`snapshot_data_name\` and is distinct from any per-entry name. Yjs events carry \`doc_uuid\` and \`bytes\`.
- NDN names use ndnd URI formatting; \`*_tlv_hex\` hold the exact Name TLV value. Wide integers are decimal strings.

## Replay
\`\`\`js
import * as Y from 'yjs';
const doc = new Y.Doc();
for (const row of rowsForDoc) Y.applyUpdateV2(doc, Uint8Array.from(atob(row.update_b64), c => c.charCodeAt(0)));
// or apply yjs/<db_key>/<doc_key>.stored-merged.v2.bin / .in-memory.v2.bin with Y.applyUpdateV2
\`\`\`
Compare \`Y.encodeStateVector(doc)\` with \`stored.state_vector_b64\` / \`in_memory.state_vector_b64\`.
Workspace docs: \`proj\` (Map \`list\`), \`chat\`, \`invite\`; project docs: \`root\` (Map \`file_list\`) and one doc per file uuid.

## Event stages
Go (src=go): \`alo_delivered\` (publication handed to the app by ndnd ALO, incl. snapshots), \`snapshot_entry\`,
\`parse_failed\`, \`decrypt_queued\` (missing session key / ordered behind one), \`decrypt_failed\`, \`dispatched\` (decoded
Yjs delta routed to JS; other message types are not recorded), \`published\` (local Yjs ALO publish: exact object name,
boot time, seq; the publisher is the name prefix), \`state_persist_deferred\`, \`fetch_start\` / \`fetch_result\` (every
object fetch through the workspace client wrapper: \`name\` as requested, \`data_name\` as resolved, \`result\` one of
\`ok|cancelled|timeout|security|protocol|network|other\`, \`error\` verbatim; each attempt is logged, retries are not
inferred or labelled).
JS (src=js): \`yjs_received\`, \`yjs_persisted\`, \`yjs_applied\` (loaded doc), \`yjs_apply_failed\`, \`yjs_publish_queued\`,
\`yjs_compacted\`.

## Limitations
See \`manifest.json\` \`not_captured\`. Unknown is never reported as empty: absent data is marked with a status such as
\`not_captured\`, \`not_loaded\`, \`absent\`, \`db_not_found\` or \`unsupported_in_this_environment\`. Per-Interest and gap
activity inside ndnd is not observable through existing hooks and is not inferred from state-vector cursors.
`;
