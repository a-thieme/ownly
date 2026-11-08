# Ownly agenda email pipeline

`email-agent` fetches a configured Ownly project, selects agenda date sections, renders safe HTML, and **sends email by default**. There is no preview/review gate. `--dry-run` explicitly fetches and renders without opening SMTP.

## Build and run

Use Node 23+ with the existing Ownly WASM assets in `public/` . The email code has no Go runtime or `agent-new-v2` dependency; the existing Ownly Go/WASM backend remains unchanged.

```sh
npm ci
npm run build:headless
npm run build:email

# Normal full pipeline: fetch, select, render, SEND.
node --env-file=/absolute/private/agenda-email.env dist/email/email-agent.js

# Explicit no-send run: fetch and print selected Markdown plus result status.
node --env-file=/absolute/private/agenda-email.env dist/email/email-agent.js --dry-run
```

The headless build now writes `dist/headless/headless.js`; the email build writes `dist/email/email-agent.js`. Either can be rebuilt without deleting the other. The existing browser build still replaces `dist/`; rebuild both Node targets after a browser build.

Keep the environment file and Ownly state outside the source checkout. Example **placeholder** configuration:

```dotenv
OWNLY_WORKSPACE=/ndn/example/workspace
OWNLY_PROJECT=documents
OWNLY_STATE_DIR=/absolute/private/ownly-state
AGENDA_PATH=agenda.md
AGENDA_TIMEZONE=America/Los_Angeles
EMAIL_FROM=sender@example.org
EMAIL_TO=recipient@example.org
EMAIL_SUBJECT=Weekly agenda
SMTP_HOST=smtp.example.org
SMTP_PORT=587
SMTP_SECURITY=starttls
SMTP_USER=account
SMTP_PASS=replace-outside-source-control
```

| Setting                                                          | Meaning                                                                                                                                           |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OWNLY_WORKSPACE`, `OWNLY_PROJECT`, `OWNLY_STATE_DIR`            | Required workspace/project and persistent client state directory.                                                                                 |
| `AGENDA_PATH`                                                    | Required exact project-relative exported file path, without a leading slash. No recursive guessing or first-match search.                         |
| `AGENDA_TIMEZONE`                                                | IANA timezone used to determine today's calendar date; defaults to `UTC`.                                                                         |
| `OWNLY_TIMEOUT_MS`                                               | Total headless child deadline, defaults to `180000` ms. Includes setup, refresh and drain.                                                        |
| `OWNLY_FAST_JOIN_BUNDLE`, `OWNLY_PSK_HEX`, `OWNLY_SEED_KEYCHAIN` | Optional existing headless join material. Bundle is passed through the environment, not process arguments. Existing joined state can be reopened. |
| `EMAIL_FROM`, `EMAIL_TO`                                         | Required for sending; bare email addresses, with comma-separated recipients. No built-in mailing list or default recipient.                       |
| `EMAIL_SUBJECT`                                                  | Defaults to `Ownly agenda`.                                                                                                                       |
| `SMTP_HOST`, `SMTP_PORT`                                         | Host required for sending; port defaults to `465`. Set `587` explicitly for a typical STARTTLS server.                                            |
| `SMTP_SECURITY`                                                  | `tls` (default, implicit TLS), `starttls` (TLS upgrade required), or `plain` (loopback testing only). Certificate verification stays enabled.     |
| `SMTP_USER`, `SMTP_PASS`                                         | Either both present or both absent, for a permitted unauthenticated relay.                                                                        |

## Data and failure contract

1. Validate configuration, then run the built headless client as a bounded child. No shell, executable override flag, SMTP credentials in the child environment, or raw child logs in the pipeline output.
2. Open project subscriptions, attempt the existing **outgoing** `sosRequest()` with a budget of `min(OWNLY_TIMEOUT_MS, 5000)` ms, then drain known updates to disk. Refresh is best-effort: no online responder, rejection or timeout records `unacknowledged` and continues the normal provider/disk drain. No peer acknowledgement is required to send a complete available agenda.
3. Require a zero child exit and this run's private success-only JSON result (`--result-file`). It records `status`, `outputDir`, the live project file list and `refresh=acknowledged|unacknowledged|not-requested`. A missing/invalid result, empty project, missing agenda, path escape, or empty agenda prevents sending. Previously exported/cached files are never used after a failed child.
4. Select the Markdown, render through `marked` then `sanitize-html`, and send HTML plus a text alternative through Nodemailer. Script/event attributes, unsafe URL schemes and remote images are removed. No branding footer or bottom horizontal rule is appended.
5. Emit `EMAIL RESULT:` with `status=sent` or `dry-run`, `outputPath`, selected `dates`, `staleFallback` and `refresh` (also reported for dry-runs). `sent` means SMTP accepted all configured recipients, **not** inbox delivery. Errors exit nonzero. Raw SMTP diagnostics are suppressed because they may include private information.

There is **no automatic SMTP retry** or duplicate-send database. A lost acknowledgement may mean the server accepted the message; inspect the outcome before manually rerunning. A later selection/render/send error can leave a valid fetched file on disk, but it does not cause a silent send retry.

Refresh acknowledgement and drain are local evidence, **not proof of globally newest peer state**. SOS asks an available peer to republish; propagation, unavailable peers, and unobserved updates still matter. A peer must be online to acknowledge refresh, but a client with persisted provider state can export complete available data without that acknowledgement. `acknowledged` means SOS completed successfully; `unacknowledged` means the requested SOS failed or exceeded its budget; `not-requested` applies when standalone headless runs omit `--refresh` (the email pipeline always requests it). These statuses do not claim offline data is fresh. Incomplete/empty data, setup/join failures, bad configuration and SMTP failures still stop the run; no arbitrary cached-file fallback is used. Live workspace fetch-to-email delivery is not established by the offline tests below.

## Calendar selection

Recognize level-two headings beginning `## YYYY-MM-DD` outside fenced code. Keep the document preamble and sections from Monday of the previous week onward, including every future week, in original document order. Ordinary undated headings stay with their surrounding section. Calendar heading dates are not converted from UTC instants, avoiding the previous Go implementation's timezone shift at a Monday cutoff.

If every dated section is stale, keep the two newest by calendar date (still in document order) and report `staleFallback=true`. This improves on assuming the first two sections are newest. Documents without dated headings pass through unchanged; invalid calendar headings fail rather than rolling into another month.

## Node consumer and portability

The headless consumer uses the upstream Go/WASM **Node app**, its in-memory packet store and directory keychain, and the existing Node SQLite project/stats/boot-state databases. It does not emulate `window`, replace `process`, inject browser storage factories, modify Go protocols, or require DNS/certificate-issuance tools. Supply already-issued testbed identity key/certificate files with `OWNLY_SEED_KEYCHAIN`, or reuse a compatible joined state. The state directory must be dedicated to this client; do not point it at another concurrently running client.

The email agent launches Node by absolute `process.execPath`. This matters because Go's WASM HTTP transport disables JavaScript fetch when `process.argv0` begins with `node`. For standalone headless diagnostics, also invoke Node by its **absolute executable path**, for example `"$(command -v node)" dist/headless/headless.js --help` in a POSIX shell. No `argv0` or process-global override is installed.

Only consumer flows are included: reopen or join, open project subscriptions, refresh, drain, export. Workspace creation, publishing, owner invitations, diagnostic classifiers and DSK retries from other clients are not included. A first-time join still depends on upstream authorization, an issued identity, and available peers. Fast-join bundle import uses the existing upstream API and is not a promise that certificate-free joins work on all servers.

The native packet store is intentionally nonpersistent; project documents, workspace metadata, boot state, keychain and exported files persist using upstream implementations. Reopening the consumer relies on the existing project/boot-state recovery behavior. The build copies the repository's original public WASM assets. There is no WASM-path environment override. The unchanged shared bootstrap may log an IndexedDB-missing auto-purge warning for its unused browser keychain shim; the native Go keychain still boots and persists independently. Node 26 can also report an unavailable localStorage warning from an imported UI dependency; neither warning is suppressed.

## Verification

```sh
npm ci
npm run type-check
npm run type-check:headless
npm run type-check:email
npm run build-only
npm run test:email
npm run build:email
```

`test:email` builds both Node bundles first. Tests cover selection/rendering, default-send and explicit dry-run through source and the shipped email bundle, real loopback SMTP acceptance/rejection, bounded child exit/results/deadlines, bounded best-effort refresh-before-drain and private success exports through both source and built headless orchestration, all three refresh statuses through loopback SMTP and email results, failed/empty/stale drains even without a peer, Node filesystem adapters, synchronous Go filesystem callbacks, and real WASM boot. The WASM smoke blocks all external fetch/WebSocket access, checks the native keychain and API, then checks that FCH reaches a denied JavaScript fetch. It does not connect to a workspace or send external email. Build/typecheck are separate from live authorization and distributed freshness guarantees.

The weekly-call reminder, Zoom URL and Friday 09:00–11:00 Pacific schedule remain in HTML. No “Sent via Ownly” footer or bottom rule is added; the reminder's top separator remains. Attribution for the earlier Go template/selection behavior is in [agenda-email-attribution.md](agenda-email-attribution.md).
