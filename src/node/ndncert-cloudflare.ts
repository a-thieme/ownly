import { Resolver } from 'node:dns/promises';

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
  const base = `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(env.CLOUDFLARE_ZONE_ID)}/dns_records`;
  const requestTimeout = 10_000;
  const request = async (method: string, suffix: string, body?: unknown, absent = false) => {
    const controller = new AbortController();
    let failureMessage = `Cloudflare ${method} transport failed or timed out`;
    try {
      return await bounded(
        (async () => {
          const response = await fetch(base + suffix, {
            method,
            headers: {
              Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}`,
              'Content-Type': 'application/json',
            },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: controller.signal,
          });
          failureMessage = `Cloudflare ${method} invalid response or timeout (HTTP ${response.status})`;
          const data = await response.json();
          if (
            absent &&
            response.status === 404 &&
            data.errors?.some((e: { code: number }) => e.code === 81044)
          )
            return null;
          failureMessage = `Cloudflare ${method} failed (HTTP ${response.status})`;
          if (!response.ok || data.success !== true) throw new Error(failureMessage);
          return data.result;
        })(),
        requestTimeout,
        `Cloudflare ${method}`,
      );
    } catch {
      // Provider response bodies and fetch errors can contain credentials.
      throw new Error(failureMessage);
    } finally {
      controller.abort();
    }
  };
  const deadline = Date.now() + timeout;
  let ended = false;
  const remaining = () => {
    if (ended || Date.now() >= deadline) throw new Error('DNS enrollment timed out or ended');
    return deadline - Date.now();
  };
  const pause = () =>
    bounded(
      new Promise((resolve) => setTimeout(resolve, Math.min(2_000, remaining()))),
      remaining(),
      'DNS propagation',
    );
  let callbackError: unknown;
  let failure: unknown;
  let active: Promise<string> | undefined;
  let owned: { id: string; type: string; name: string; content: string } | undefined;
  const resolver = new Resolver({ timeout: requestTimeout, tries: 1 });
  try {
    await bounded(
      (async () => {
        await api.connect_testbed();
        remaining();
        await api.ndncert_dns(domain, (recordName, content, status) => {
          const work = async () => {
            try {
              remaining();
              const name = recordName.replace(/\.$/, '');
              if (name.toLowerCase() !== `_ndncert-challenge.${domain}`.toLowerCase())
                throw new Error('Unexpected DNS challenge record');
              if (!owned) {
                const created = await request('POST', '', { type: 'TXT', name, content, ttl: 60 });
                if (typeof created?.id !== 'string' || !created.id)
                  throw new Error('Cloudflare create response missing record ID');
                owned = { id: created.id, type: 'TXT', name, content };
              }
              remaining();
              const current = await request('GET', '/' + encodeURIComponent(owned!.id));
              if (current.type !== 'TXT' || current.name !== name || current.content !== content)
                throw new Error('Cloudflare TXT readback mismatch');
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
                  // Negative caching and transient resolver failures can outlast the API write.
                }
                await pause();
              }
            } catch (error) {
              callbackError ??= error;
              throw error;
            }
          };
          active = work();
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
    failure = callbackError ?? error;
  } finally {
    ended = true;
    resolver.cancel();
    // WASM has no cancellation API. Fence late callbacks and drain the bounded
    // in-flight callback before cleanup, so it cannot create records afterward.
    await active?.catch(() => {});
    if (owned) {
      try {
        const suffix = '/' + encodeURIComponent(owned.id);
        const current = await request('GET', suffix);
        if (
          current.type !== 'TXT' ||
          current.name !== owned.name ||
          current.content !== owned.content
        )
          throw new Error('Owned Cloudflare TXT changed; refusing deletion');
        await request('DELETE', suffix);
        if (await request('GET', suffix, undefined, true))
          throw new Error('Cloudflare TXT deletion not confirmed');
      } catch (cleanupError) {
        if (failure) {
          const message = (error: unknown) =>
            error instanceof Error ? error.message : 'Unknown failure';
          failure = new AggregateError(
            [failure, cleanupError],
            `${message(failure)}; TXT cleanup failed: ${message(cleanupError)}`,
          );
        } else failure = cleanupError;
      }
    }
  }
  if (failure) throw failure;
}
