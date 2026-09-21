// Academia login flow for the Worker runtime (standard fetch only).
//
// Mirrors server/index.cjs semantics: CSRF bootstrap → locate → lookup →
// password → redirect follow → session termination → portal + warmup.
// Cookie handling is manual (no cookiejar in Workers): `Jar` accumulates
// name=value pairs from Set-Cookie headers and replays them.
//
// Live note (Sep 2026): scripted locate/lookup calls now get generic Zoho
// 400 pages while the real browser flow works — likely TLS/bot mitigation.
// If production logins start failing at csrf/user-id extraction, suspect
// this before anything else; the flow below is otherwise unchanged.
//
// `fetchImpl` injection keeps this unit-testable with mocked upstream
// fixtures (never real credentials in tests).

export const ACADEMIA_BASE = 'https://academia.srmist.edu.in'
export const ACADEMIA_ORG = '40-10002227248'
export const WORKER_LOGIN_VERSION = 'worker-academia/1'

export type FetchImpl = typeof fetch

export class Jar {
  private cookies = new Map<string, string>()

  ingest(headers: Headers): void {
    // undici Headers.getSetCookie() is available in Workers + Node 24.
    const getSetCookie = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie
    const rawList = typeof getSetCookie === 'function' ? getSetCookie.call(headers) : []
    const combined = headers.get('set-cookie')
    const all = rawList.length > 0 ? rawList : combined ? [combined] : []
    for (const entry of all) {
      const pair = entry.split(';', 1)[0] ?? ''
      const eq = pair.indexOf('=')
      if (eq > 0) {
        this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim())
      }
    }
  }

  header(): string {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ')
  }

  csrf(): string | null {
    return this.cookies.get('iamcsr') ?? null
  }

  get size(): number {
    return this.cookies.size
  }
}

const UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'

export interface LoginSuccess {
  cookieString: string
  sessionTerminated: boolean
}

export class LoginFailed extends Error {
  readonly reason: string
  readonly status: number
  constructor(reason: string, message: string, status = 401) {
    super(message)
    this.name = 'LoginFailed'
    this.reason = reason
    this.status = status
  }
}

function extractCsrf(jar: Jar, signinHtml: string): string | null {
  const fromJar = jar.csrf()
  if (fromJar) return fromJar
  const m = signinHtml.match(/iamcsrcoo=([a-f0-9-]{36})/)
  return m?.[1] ?? null
}

function isTimeout(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const record = err as { name?: unknown; message?: unknown }
  return record.name === 'TimeoutError' || /timed out|timeout|abort/i.test(String(record.message ?? ''))
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`upstream timed out after ${ms}ms`)), ms)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Run the Zoho IAM login. Returns the authenticated cookie string.
 * Throws LoginFailed (auth problems) or Error (network/timeout).
 */
export async function academiaLogin(
  email: string,
  password: string,
  fetchImpl: FetchImpl = fetch,
): Promise<LoginSuccess> {
  const normalizedEmail = email.trim().toLowerCase()
  if (!normalizedEmail || !password) {
    throw new LoginFailed('missing_credentials', 'Email and password required', 400)
  }
  const jar = new Jar()
  const portalUrl = `${ACADEMIA_BASE}/portal/academia-academic-services`
  const serviceUrl = `${portalUrl}/redirectFromLogin`
  const headersFor = (csrf: string | null): Record<string, string> => ({
    'User-Agent': UA,
    Origin: ACADEMIA_BASE,
    Referer: `${ACADEMIA_BASE}/accounts/p/${ACADEMIA_ORG}/signin`,
    ...(csrf ? { 'X-ZCSRF-TOKEN': `iamcsrcoo=${csrf}` } : {}),
  })

  // Step 1: sign-in bootstrap (CSRF + session cookies).
  let signinHtml = ''
  try {
    const signinRes = await withTimeout(
      fetchImpl(
        `${ACADEMIA_BASE}/accounts/p/${ACADEMIA_ORG}/signin?hide_fp=true&orgtype=40&service_language=en&serviceurl=${encodeURIComponent(serviceUrl)}`,
        { headers: { 'User-Agent': UA }, redirect: 'manual' },
      ),
      45000,
    )
    jar.ingest(signinRes.headers)
    signinHtml = await signinRes.text()
  } catch (err) {
    if (isTimeout(err)) throw new LoginFailed('upstream_timeout', 'Login timed out contacting SRM', 504)
    throw err
  }
  const csrf = extractCsrf(jar, signinHtml)
  if (!csrf) {
    throw new LoginFailed('csrf_extract_failed', 'Could not extract security token. Try again.')
  }

  // Step 2: locate (org discovery, best-effort).
  await withTimeout(
    fetchImpl(`${ACADEMIA_BASE}/accounts/p/${ACADEMIA_ORG}/accounts/public/api/locate?orgtype=40&service_language=en`, {
      method: 'POST',
      headers: headersFor(csrf),
      redirect: 'manual',
    }).then((r) => r.text()),
    45000,
  ).catch((err) => {
    if (isTimeout(err)) throw new LoginFailed('upstream_timeout', 'Login timed out contacting SRM', 504)
    throw err
  })

  // Step 3: lookup → numeric userId + digest.
  const lookupRes = await withTimeout(
    fetchImpl(`${ACADEMIA_BASE}/accounts/p/${ACADEMIA_ORG}/signin/v2/lookup/${encodeURIComponent(email)}`, {
      method: 'POST',
      headers: { ...headersFor(csrf), 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: new URLSearchParams({
        mode: 'primary',
        orgtype: '40',
        service_language: 'en',
        serviceurl: serviceUrl,
      }).toString(),
      redirect: 'manual',
    }),
    45000,
  )
  jar.ingest(lookupRes.headers)
  const lookupData = (await lookupRes.json()) as {
    lookup?: { identifier?: unknown; digest?: unknown }
  }
  const userId = lookupData?.lookup?.identifier
  if (typeof userId !== 'string' || !/^\d+$/.test(userId)) {
    // Anti-enumeration: same generic message as wrong password.
    throw new LoginFailed('auth_failed', 'Invalid email or password.')
  }
  const digest = typeof lookupData?.lookup?.digest === 'string' ? (lookupData.lookup.digest as string) : ''

  // Step 4: password submit (Zoho reports auth failure in the BODY, HTTP 200).
  const pwParams = new URLSearchParams({ orgtype: '40', service_language: 'en', serviceurl: serviceUrl })
  if (digest) pwParams.set('digest', digest)
  const pwRes = await withTimeout(
    fetchImpl(`${ACADEMIA_BASE}/accounts/p/${ACADEMIA_ORG}/signin/v2/primary/${userId}/password?${pwParams}`, {
      method: 'POST',
      headers: { ...headersFor(extractCsrf(jar, '') ?? csrf), 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: JSON.stringify({ passwordauth: { password } }),
      redirect: 'manual',
    }),
    45000,
  )
  jar.ingest(pwRes.headers)
  const pwData = (await pwRes.json()) as {
    status_code?: unknown
    errors?: { message?: unknown }[]
    passwordauth?: { redirect_uri?: unknown }
  }
  const pwStatus = typeof pwData?.status_code === 'number' ? pwData.status_code : 0
  if (pwStatus >= 400 || (Array.isArray(pwData?.errors) && pwData.errors.length > 0)) {
    throw new LoginFailed('auth_failed', 'Invalid email or password.')
  }
  const redirectUri = pwData?.passwordauth?.redirect_uri
  if (typeof redirectUri !== 'string' || !redirectUri) {
    throw new LoginFailed('auth_failed', 'Invalid email or password.')
  }

  // Step 5: follow redirect; clear sessions on the block-sessions branch.
  let sessionTerminated = false
  const isBlockSessions = redirectUri.includes('block-sessions')
  await fetchImpl(redirectUri, { headers: headersFor(csrf), redirect: 'manual' }).catch(() => undefined)
  if (isBlockSessions) {
    const delResp = await fetchImpl(
      `${ACADEMIA_BASE}/accounts/p/${ACADEMIA_ORG}/webclient/v1/announcement/pre/blocksessions`,
      {
        method: 'DELETE',
        headers: { ...headersFor(csrf), 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        redirect: 'manual',
      },
    ).catch(() => undefined)
    sessionTerminated = (delResp?.status ?? 500) < 400
    await fetchImpl(
      `${ACADEMIA_BASE}/accounts/p/${ACADEMIA_ORG}/preannouncement/block-sessions/next?status=2&serviceurl=${encodeURIComponent(serviceUrl)}`,
      { headers: headersFor(csrf), redirect: 'manual' },
    ).catch(() => undefined)
  } else {
    await fetchImpl(`${ACADEMIA_BASE}/accounts/p/${ACADEMIA_ORG}/webclient/v1/account/self/user/self/activesessions`, {
      method: 'DELETE',
      headers: headersFor(csrf),
      redirect: 'manual',
    }).catch(() => undefined)
  }

  // Step 6: portal entry + attendance warmup.
  await withTimeout(
    fetchImpl(`${portalUrl}/redirectFromLogin`, { headers: headersFor(csrf), redirect: 'follow' }).then((r) => r.text()),
    45000,
  )
  await withTimeout(
    fetchImpl(`${ACADEMIA_BASE}/srm_university/academia-academic-services/page/My_Attendance`, {
      headers: headersFor(csrf),
      redirect: 'manual',
    }).then((r) => r.text()),
    30000,
  )

  const cookieString = jar.header()
  if (!cookieString) {
    throw new LoginFailed('cookie_not_obtained', 'Authentication failed. Could not obtain session.')
  }
  return { cookieString, sessionTerminated }
}
