import Cloudflare from 'cloudflare';
import { Resolver } from 'node:dns/promises';
import { setTimeout as delay } from 'node:timers/promises';

type EnrollmentApi = {
  has_testbed_key(): Promise<boolean>;
  connect_testbed(): Promise<void>;
  ndncert_dns(
    domain: string,
    confirm: (name: string, value: string, status: string) => Promise<string>,
  ): Promise<void>;
};

async function bounded<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), Math.max(1, ms));
      }),
    ]);
  } finally {
    clearTimeout(timer!);
  }
}

// SDK errors include response bodies; report status without leaking credentials.
function safeError(error: unknown): Error {
  if (error instanceof Cloudflare.APIError)
    return new Error(`Cloudflare request failed${error.status ? ` (HTTP ${error.status})` : ''}`);
  return error instanceof Error ? error : new Error('DNS enrollment failed');
}

export async function ensureTestbedCertificate(
  api: EnrollmentApi,
  env: NodeJS.ProcessEnv = process.env,
  timeout = 120_000,
) {
  if (await bounded(api.has_testbed_key(), timeout, 'Testbed key lookup')) return;
  const domain = env.OWNLY_NDNCERT_DOMAIN;
  if (!domain) return;
  if (!env.CLOUDFLARE_API_TOKEN || !env.CLOUDFLARE_ZONE_ID)
    throw new Error('DNS enrollment requires CLOUDFLARE_API_TOKEN and CLOUDFLARE_ZONE_ID');
  const client = new Cloudflare({
    apiToken: env.CLOUDFLARE_API_TOKEN,
    timeout: 10_000,
    // Retrying an uncertain create can leave a second, untracked TXT record.
    maxRetries: 0,
  });
  const zone = { zone_id: env.CLOUDFLARE_ZONE_ID };
  const resolver = new Resolver({ timeout: 10_000, tries: 1 });
  const deadline = Date.now() + timeout;
  let ended = false;
  const remaining = () => {
    if (ended || Date.now() >= deadline) throw new Error('DNS enrollment timed out or ended');
    return deadline - Date.now();
  };
  const pause = () => delay(Math.min(2_000, remaining()));
  let owned: { id: string; name: string; content: string } | undefined;
  const checkRecord = async () => {
    const record = await client.dns.records.get(owned!.id, zone);
    if (record.type !== 'TXT' || record.name !== owned!.name || record.content !== owned!.content)
      throw new Error('Cloudflare TXT changed; refusing to use or delete it');
  };
  let callbackError: Error | undefined;
  let failure: Error | undefined;
  let active: Promise<string> | undefined;
  try {
    await bounded(
      (async () => {
        await api.connect_testbed();
        remaining();
        await api.ndncert_dns(domain, (recordName, content, status) => {
          active = (async () => {
            try {
              remaining();
              const name = recordName.replace(/\.$/, '');
              if (name.toLowerCase() !== `_ndncert-challenge.${domain}`.toLowerCase())
                throw new Error('Unexpected DNS challenge record');
              if (!owned) {
                const record = await client.dns.records.create({
                  ...zone,
                  type: 'TXT',
                  name,
                  content,
                  ttl: 60,
                });
                owned = { id: record.id, name, content };
              }
              remaining();
              await checkRecord();
              if (status === 'wrong-record') await pause();
              while (true) {
                remaining();
                try {
                  const answers = await bounded(
                    resolver.resolveTxt(name),
                    remaining(),
                    'DNS propagation',
                  );
                  remaining();
                  if (answers.some((chunks) => chunks.join('') === content)) return 'ready';
                } catch {
                  remaining();
                  // Allow negative DNS caching and transient resolver failures to clear.
                }
                await pause();
              }
            } catch (error) {
              // The WASM bridge replaces callback rejection with an empty confirmation.
              callbackError ??= safeError(error);
              throw callbackError;
            }
          })();
          return active;
        });
        if (callbackError) throw callbackError;
        if (!(await api.has_testbed_key()))
          throw new Error('DNS enrollment completed without a valid testbed key');
      })(),
      timeout,
      'DNS enrollment',
    );
  } catch (error) {
    failure = callbackError ?? safeError(error);
  } finally {
    ended = true;
    resolver.cancel();
    // Go cannot cancel enrollment. Fence late callbacks and finish any in-flight
    // publication before deleting the record, including after a timeout.
    await active?.catch(() => {});
    if (owned) {
      try {
        await checkRecord();
        await client.dns.records.delete(owned.id, zone);
        const record = await client.dns.records.get(owned.id, zone).catch((error: unknown) => {
          if (error instanceof Cloudflare.NotFoundError) return null;
          throw error;
        });
        if (record) throw new Error('Cloudflare TXT deletion not confirmed');
      } catch (error) {
        const cleanupError = safeError(error);
        failure = failure
          ? new AggregateError(
              [failure, cleanupError],
              `${failure.message}; TXT cleanup failed: ${cleanupError.message}`,
            )
          : cleanupError;
      }
    }
  }
  if (failure) throw failure;
}
