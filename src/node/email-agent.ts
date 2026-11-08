import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  calendarDate,
  renderAgenda,
  selectAgenda,
  sendAgenda,
  validateMail,
  type MailConfig,
} from './agenda-sending';

type Env = Record<string, string | undefined>;
type FetchConfig = {
  workspace: string;
  project: string;
  stateDir: string;
  timeout: number;
  env: Env;
};

const required = (env: Env, key: string) => {
  const value = env[key];
  if (!value?.trim()) throw new Error(`Missing ${key}`);
  return value;
};

/** A bounded child, no shell, no raw child logs (bundles/WASM dumps contain secrets). */
export async function fetchOwnly(
  config: FetchConfig,
  launch: typeof spawn = spawn,
): Promise<unknown> {
  await mkdir(config.stateDir, { recursive: true, mode: 0o700 });
  const runDir = await mkdtemp(path.join(config.stateDir, '.email-export-'));
  const resultFile = path.join(runDir, 'result.json');
  const env = { ...config.env };
  for (const key of Object.keys(env))
    if (key.startsWith('SMTP_') || key.startsWith('EMAIL_')) delete env[key];
  const args = [
    fileURLToPath(new URL('../headless/headless.js', import.meta.url)),
    '--wksp',
    config.workspace,
    '--proj',
    config.project,
    '--state-dir',
    config.stateDir,
    '--timeout',
    String(config.timeout),
    '--refresh',
    '--result-file',
    resultFile,
  ];
  if (env.OWNLY_SEED_KEYCHAIN) args.push('--seed-keychain', path.resolve(env.OWNLY_SEED_KEYCHAIN));
  try {
    await new Promise<void>((resolve, reject) => {
      const child = launch(process.execPath, args, { env, stdio: 'ignore' });
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
      }, config.timeout);
      child.on('error', () => {
        clearTimeout(timer);
        reject(new Error('Ownly fetch could not start'));
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        if (code === 0 && !signal) resolve();
        else reject(new Error('Ownly fetch failed or timed out; no email sent'));
      });
    });
    try {
      return JSON.parse(await readFile(resultFile, 'utf8'));
    } catch {
      throw new Error('Ownly export result missing or invalid; no email sent');
    }
  } finally {
    await rm(runDir, { recursive: true, force: true });
  }
}

/** Dependencies are a unit-test seam, never CLI/environment executable overrides. */
export async function runEmailAgent(
  args: string[],
  env: Env = process.env,
  dependencies: {
    fetch?: (config: FetchConfig) => Promise<unknown>;
    now?: Date;
  } = {},
) {
  if (args.some((arg) => arg !== '--dry-run'))
    throw new Error('Only --dry-run and --help are supported');
  const dryRun = args.includes('--dry-run');
  const config: FetchConfig = {
    workspace: required(env, 'OWNLY_WORKSPACE'),
    project: required(env, 'OWNLY_PROJECT'),
    stateDir: path.resolve(required(env, 'OWNLY_STATE_DIR')),
    timeout: Number(env.OWNLY_TIMEOUT_MS ?? '180000'),
    env,
  };
  const agendaPath = required(env, 'AGENDA_PATH');
  if (!Number.isSafeInteger(config.timeout) || config.timeout < 1 || config.timeout > 2_147_483_647)
    throw new Error('Invalid OWNLY_TIMEOUT_MS');
  if (
    path.isAbsolute(agendaPath) ||
    agendaPath.split(/[\\/]/).some((part) => part === '..' || part === '.')
  )
    throw new Error('Invalid AGENDA_PATH; use a project-relative path');
  const today = calendarDate(dependencies.now ?? new Date(), env.AGENDA_TIMEZONE ?? 'UTC');
  let mail: MailConfig | undefined;
  if (!dryRun)
    mail = {
      from: required(env, 'EMAIL_FROM'),
      to: required(env, 'EMAIL_TO')
        .split(',')
        .map((s) => s.trim()),
      subject: env.EMAIL_SUBJECT ?? 'Ownly agenda',
      smtp: {
        host: required(env, 'SMTP_HOST'),
        port: Number(env.SMTP_PORT ?? '465'),
        security: (env.SMTP_SECURITY ?? 'tls') as MailConfig['smtp']['security'],
        user: env.SMTP_USER,
        pass: env.SMTP_PASS,
      },
    };
  if (mail) validateMail(mail);
  const raw = await (dependencies.fetch ?? fetchOwnly)(config);
  if (!raw || typeof raw !== 'object') throw new Error('Invalid Ownly export result');
  const result = raw as { status?: string; outputDir?: string; files?: string[]; refresh?: string };
  if (
    result.status !== 'complete' ||
    !['acknowledged', 'unacknowledged', 'not-requested'].includes(result.refresh ?? '') ||
    !result.outputDir ||
    !Array.isArray(result.files)
  ) {
    throw new Error('Ownly export incomplete or invalid refresh status; no email sent');
  }
  if (!result.files.includes(agendaPath))
    throw new Error('Configured agenda absent from exported project');
  const root = await realpath(result.outputDir);
  const outputPath = await realpath(path.resolve(root, agendaPath));
  if (!outputPath.startsWith(root + path.sep))
    throw new Error('Agenda path escapes exported project');
  const markdown = await readFile(outputPath, 'utf8');
  if (!markdown.trim()) throw new Error('Agenda is empty; no email sent');
  const selection = selectAgenda(markdown, today);
  if (dryRun) {
    return {
      status: 'dry-run' as const,
      refresh: result.refresh,
      outputPath,
      dates: selection.dates,
      staleFallback: selection.staleFallback,
      markdown: selection.markdown,
      html: renderAgenda(selection.markdown),
    };
  }
  const sent = await sendAgenda(selection.markdown, mail!);
  return {
    ...sent,
    outputPath,
    dates: selection.dates,
    staleFallback: selection.staleFallback,
    refresh: result.refresh,
  };
}

const HELP = `Ownly agenda email agent — fetch, select, render and SEND by default.
Usage: node dist/email/email-agent.js [--dry-run]
Required: OWNLY_WORKSPACE, OWNLY_PROJECT, OWNLY_STATE_DIR, AGENDA_PATH
Sending: EMAIL_FROM, EMAIL_TO (comma-separated), SMTP_HOST
Optional: EMAIL_SUBJECT, AGENDA_TIMEZONE (UTC), OWNLY_TIMEOUT_MS (180000),
OWNLY_FAST_JOIN_BUNDLE, OWNLY_PSK_HEX, OWNLY_SEED_KEYCHAIN,
SMTP_PORT (465), SMTP_SECURITY (tls|starttls|plain), SMTP_USER, SMTP_PASS.
--dry-run fetches and prints selected Markdown without opening SMTP.
Peer refresh is best-effort (at most 5000 ms); complete available agenda data is required.
EMAIL RESULT reports refresh=acknowledged|unacknowledged|not-requested.
Refresh/drain is not proof of globally latest peer state.`;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.slice(2).includes('--help')) console.log(HELP);
  else
    runEmailAgent(process.argv.slice(2))
      .then((result) => {
        if (result.status === 'dry-run') console.log(result.markdown);
        // Print no raw child logs, transport response or credentials.
        console.log(
          'EMAIL RESULT: ' +
            JSON.stringify({
              status: result.status,
              outputPath: result.outputPath,
              dates: result.dates,
              staleFallback: result.staleFallback,
              refresh: result.refresh,
            }),
        );
      })
      .catch((error) => {
        console.error('FATAL: ' + error.message);
        process.exitCode = 1;
      });
}
