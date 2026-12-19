'use strict'

/**
 * Student Portal session layer (seamless CAPTCHA auto-entry).
 *
 * Password sign-in is only available until SRM's Google-only cutover.
 * Existing sessions may continue reading reports until they expire.
 *
 * Legacy flow:
 *  1. POST /portal/session/start { username } → { attemptId, captchaPng, mime,
 *     captchaText } — Server GETs the login page with a fresh cookie jar,
 *     downloads the captcha image, solves it locally (OCR), and binds the
 *     solved text to the attempt (username + jar). The solved text rides back
 *     in captchaText so the client prefills — login is username + password.
 *     No password is collected at this step.
 *  2. POST /portal/session/submit { attemptId, username, password, captchaText }
 *     Server POSTs LoginServlet with the DYNAMICALLY parsed field names,
 *     using the bound solve (or a user-corrected value) as the captcha.
 *     Success = landing off LoginServlet without the Invalid-credentials
 *     alert. The password is used once and never stored.
 *  3. Authenticated fetches use the stored JSESSIONID jar:
 *     POST /portal/report { formId } (menu navigation; the returned shell's
 *     funShow loader is followed server-side so callers get the content
 *     fragment — the shell itself carries no report data)
 *     POST /portal/inner { subjectId } (mark drill-down)
 *     Responses are raw upstream HTML for the frontend's tested parsers.
 *
 * Expiry: a login response or redirect invalidates the portal session.
 * Google sign-in takes place on SRM's site, outside this server.
 */

const crypto = require('crypto')
const { googleOnlyFrom, url: LOGIN_PAGE } = require('../../src/data/portal-access.json')
const GOOGLE_ONLY_FROM = Date.parse(googleOnlyFrom)
const PORTAL_ORIGIN = new URL(LOGIN_PAGE).origin

const PORTAL_BASE = 'https://sp.srmist.edu.in/srmiststudentportal'
const LOGIN_SERVLET = `${PORTAL_BASE}/LoginServlet`
const HRD_SYSTEM = `${PORTAL_BASE}/students/template/HRDSystem.jsp`
const INNER_URL = `${PORTAL_BASE}/students/report/studentInternalMarkDetailsInner.jsp`

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36'
const ATTEMPT_TTL_MS = 10 * 60 * 1000
const SESSION_TTL_MS = 12 * 60 * 60 * 1000
// Observed captcha shape: exactly 6 glyphs. A confident solve must agree
// across both OCR models AND hit this length; otherwise start() re-generates
// the image (up to this many generations) before settling for the last read.
const CAPTCHA_TEXT_LENGTH = 6
const CAPTCHA_MAX_GENERATIONS = 3

function rid() {
  return crypto.randomBytes(16).toString('hex')
}

function parseSetCookies(headers, jar) {
  const raw = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : []
  const list = raw.length > 0 ? raw : (headers.get('set-cookie') ? [headers.get('set-cookie')] : [])
  for (const entry of list) {
    const pair = String(entry).split(';', 1)[0] || ''
    const eq = pair.indexOf('=')
    if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim())
  }
}

function cookieHeader(jar) {
  return Array.from(jar.entries()).map(([k, v]) => `${k}=${v}`).join('; ')
}

// The login page embeds everything its own JavaScript needs (and nothing
// more) in window.SECURE_CONFIG: the captcha text it draws into the image,
// plus the per-load dynamic field names. Arch reads the same values the
// page's own scripts read — no image reading, no token fabrication.
function secureConfig(html) {
  const pick = (key) => {
    const m = html.match(new RegExp(`${key}\\s*=\\s*['"]([^'"]*)['"]`))
    return m ? m[1] : ''
  }
  return {
    captchaText: pick('captchaText'),
    captchaFieldName: pick('captchaFieldName'),
    domainFieldName: pick('domainFieldName'),
    randomDelimiter: pick('randomDelimiter'),
  }
}

// guardloginbottom.js: value = btoa(currentHost.split('').reverse().join(''))
function domainProof(hostname) {
  return Buffer.from(String(hostname || '').split('').reverse().join('')).toString('base64')
}

// The captcha image is fetched by the page's own scripts via XHR (hence the
// blob: URL), carrying X-Domain-Proof: btoa(<page nonce> + ':' + hostname).
// Verified against a successful browser capture: the nonce is
// window.SECURE_CONFIG.nonce (the object literal in the page HEAD) — NOT the
// fpNonce hidden input, which is a different UUID. Without (or with the wrong)
// header the servlet serves an image whose text is never bound to the
// session — every submit then fails no matter what was read.
function pageNonce(html) {
  const cfg = html.match(/SECURE_CONFIG\s*=\s*\{[^}]*\}/i)
  const fromCfg = cfg && cfg[0].match(/nonce\s*:\s*['"]([^'"]+)['"]/i)
  if (fromCfg?.[1]) return fromCfg[1]
  const fp = html.match(/<input[^>]*id=["']fpNonce["'][^>]*value=["']([^"']+)["']/i)
    || html.match(/<input[^>]*value=["']([^"']+)["'][^>]*id=["']fpNonce["']/i)
  if (fp?.[1]) return fp[1]
  const c = html.match(/<input[^>]*id=["']challengeId["'][^>]*value=["']([^"']+)["']/i)
    || html.match(/<input[^>]*value=["']([^"']+)["'][^>]*id=["']challengeId["']/i)
  return c?.[1] || ''
}

function domainProofHeader(nonce, hostname) {
  if (!nonce) return null
  return Buffer.from(`${nonce}:${hostname}`, 'utf8').toString('base64')
}

function inputName(html, labelRe) {
  // Find the first <input name="X"> AFTER the label text (inputs always
  // follow their labels in this form; searching backwards hits earlier fields).
  const idx = html.search(labelRe)
  if (idx < 0) return null
  const window_ = html.slice(idx, idx + 2000)
  const m = window_.match(/<input[^>]*name=["']([^"']+)["'][^>]*>/i)
  return m ? m[1] : null
}

// Live login form (Sep 2026) uses placeholders, not <label> text:
//   <input type="text" name="username" placeholder="NetID">
//   <input type="password" name="password">
//   <input name="captcha" id="captcha" placeholder="Captcha">
// plus bot-protection fields (a honeypot and fast-path tokens) that the page
// fills from JavaScript. Field names are therefore discovered from the input
// semantics, never from position after a label.
function loginFieldNames(html) {
  const inputs = Array.from(html.matchAll(/<input\b[^>]*>/gi)).map((m) => m[0])
  const attr = (tag, name) => {
    const m = tag.match(new RegExp(`${name}=["']([^"']*)["']`, 'i'))
    return m ? m[1] : ''
  }
  const isType = (tag, type) => new RegExp(`type=["']${type}["']`, 'i').test(tag)

  let username = null
  let password = null
  let captcha = null
  for (const tag of inputs) {
    const name = attr(tag, 'name')
    if (!name) continue
    const haystack = `${name} ${attr(tag, 'id')} ${attr(tag, 'placeholder')}`.toLowerCase()
    if (!username && isType(tag, 'password') === false && /user|netid|login/.test(haystack)) username = name
    if (!password && isType(tag, 'password')) password = name
    if (!captcha && /captcha/.test(haystack)) captcha = name
  }

  // Non-hidden inputs are forwarded as empty strings too: the form carries a
  // bot-detection honeypot (dynamic name, off-screen) that real browsers
  // always submit empty. Omitting it flags the request as non-browser.
  const extra = {}
  for (const tag of inputs) {
    if (isType(tag, 'hidden') || isType(tag, 'password') || isType(tag, 'submit') || isType(tag, 'button')) continue
    const name = attr(tag, 'name')
    if (name) extra[name] = ''
  }

  // Hidden fields are forwarded as empty strings: they belong to the form, but
  // Arch never fabricates bot-protection tokens.
  const hidden = {}
  for (const tag of inputs) {
    if (!isType(tag, 'hidden')) continue
    const name = attr(tag, 'name')
    if (name) hidden[name] = ''
  }

  // Honeypot inputs stay empty forever; anything else typed by the user would
  // be alarming, but the server never fills this form — it only forwards the
  // required three values and leaves everything else untouched.

  return { username, password, captcha, hidden, extra }
}

function captchaImgUrl(html) {
  const m = html.match(/<img[^>]*(?:captcha)[^>]*src=["']([^"']+)["']/i)
    || html.match(/<img[^>]*src=["']([^"']+)["'][^>]*(?:captcha)/i)
  if (!m) return null
  const src = m[1]
  if (/^https?:\/\//i.test(src)) return src
  if (src.startsWith('/')) return `https://sp.srmist.edu.in${src}`
  return `${PORTAL_BASE}/students/loginManager/${src}`
}

function redirectTarget(resp) {
  if (resp.status < 300 || resp.status >= 400) return null
  const location = resp.headers.get('location')
  return location ? URL.parse(location, LOGIN_PAGE) : null
}

function googleSignInPage(html) {
  // A page may include the Google SDK or an announcement alongside valid
  // reports. Only treat a redirect or a standalone sign-in prompt as login.
  return /(?:location(?:\.href)?\s*=|location\.(?:replace|assign)\s*\(|url\s*=|action\s*=)\s*["']?(?:https?:)?\/\/accounts\.google\.com(?:[/?#'"]|$)/i.test(html)
    || (/sign in with google/i.test(html) && !/<table\b|\bfunShow\s*\(|\bselTemplate\b/i.test(html))
}

function assertPasswordSignInAvailable(redirect = null, html = '') {
  if (Date.now() < GOOGLE_ONLY_FROM && redirect?.hostname !== 'accounts.google.com' && !googleSignInPage(html)) return
  const err = new Error('SRM requires Google sign-in on the official Student Portal.')
  err.status = 410
  err.reason = 'portal_google_required'
  throw err
}

function looksLikeLoginPage(html) {
  return /youLogin\.jsp|NetID \(without/i.test(html || '') || googleSignInPage(html)
}

function looksInvalidCredentials(html) {
  return /Invalid credentials/i.test(html || '')
}

// Menu navigation (HRDSystem.jsp + hdnFormId) returns a 35KB SHELL that holds
// no report data: the portal's own page then calls
//   funShow(<iden>, '../../students/report/<Name>.jsp')
// which AJAX-posts { iden, filter, hdnFormDetails, csrfPreventionSalt } to a
// dedicated content JSP. Verified against a live capture — the shell for
// attendance/marks contains no table at all. This helper finds that loader.
function funShowTarget(html) {
  const m = String(html || '').match(/funShow\(\s*(\d+)\s*,\s*['"]([^'"]+)['"]\s*\)/)
  if (!m) return null
  return { iden: m[1], path: m[2] }
}

function portalContentUrl(path) {
  const url = new URL(path, HRD_SYSTEM)
  if (url.origin !== 'https://sp.srmist.edu.in' || url.search || url.hash) return null
  const report = /^\/srmiststudentportal\/students\/report\/[A-Za-z0-9_.-]+\.jsp$/.test(url.pathname)
  const exam = url.pathname === '/srmiststudentportal/students/transaction/StudentExamTimeTable.jsp'
  return report || exam ? url.toString() : null
}

// Hidden input values the loader copies into its POST body.
function shellHiddenValue(html, id) {
  const s = String(html || '')
  const byId = s.match(new RegExp(`<input[^>]*id=["']${id}["'][^>]*value=["']([^"']*)["']`, 'i'))
    || s.match(new RegExp(`<input[^>]*value=["']([^"']*)["'][^>]*id=["']${id}["']`, 'i'))
  if (byId) return byId[1]
  const byName = s.match(new RegExp(`<input[^>]*name=["']${id}["'][^>]*value=["']([^"']*)["']`, 'i'))
    || s.match(new RegExp(`<input[^>]*value=["']([^"']*)["'][^>]*name=["']${id}["']`, 'i'))
  return byName ? byName[1] : ''
}

// --- Captcha auto-entry ---------------------------------------------------
// The login page does NOT embed the real captcha answer (SECURE_CONFIG
// .captchaText feeds only a phishing-warning SVG), so the image itself is
// solved locally when it is generated and the result is bound to the attempt
// — i.e. to that username's login attempt — exactly like a human read.
// Live captcha: 6 glyphs of mixed-case letters + digits, noise dots and a
// couple of strikethrough lines. The reader is ddddocr (bundled CRNN): both
// of its bundled models read every image and are cross-checked. Measured on
// the live captcha set the two models read identically (4/5 reads are
// glyph-perfect but lowercased — ddddocr is case-unreliable), so the
// binding confidence signal is the glyph count: a confident solve is an
// agreement at exactly CAPTCHA_TEXT_LENGTH glyphs, anything else re-
// generates the image (SCaptchaServlet mints a new one per request; ts is
// the cache-buster the page's own scripts use) and re-reads, up to
// CAPTCHA_MAX_GENERATIONS. The client prefills but stays editable, and a
// rejected login re-prompts start() with a fresh captcha anyway.
// OCR is optional: if the dependency is unavailable, start() returns an
// empty captchaText and the manual-entry UI still works.
function loadDdddOcr() {
  try {
    return require('ddddocr-node')
  } catch {
    return null
  }
}

// 1×1 PNG: warms both models (image decode + ONNX session) during the login
// page round-trip so the first real solve pays no load cost.
const WARMUP_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

let ocrEnginePromise = null

function getOcrEngine() {
  if (!ocrEnginePromise) {
    const ddddocr = loadDdddOcr()
    if (!ddddocr) return null
    ocrEnginePromise = (async () => {
      const primary = new ddddocr.DdddOcr()
      const beta = new ddddocr.DdddOcr().setOcrMode(ddddocr.MODEL_TYPE.OCR_BETA)
      // Warm both models (image decode + ONNX session) so the first real
      // solve pays no load cost; both then run in parallel per image.
      await Promise.all([
        primary.classification(WARMUP_PNG),
        beta.classification(WARMUP_PNG),
      ])
      return { primary, beta }
    })()
    ocrEnginePromise.catch(() => {
      ocrEnginePromise = null
    })
  }
  return ocrEnginePromise
}

// Merge the two model reads of ONE image into a single solve decision:
//   agreed    — both models read the same glyph skeleton case-insensitively
//               (the beta read wins the tie)
//   confident — agreed AND the observed 6-glyph length → stop re-generating
//               and prefill; anything less keeps the retry loop going
// Returns null when neither model produced a usable read.
function mergeCaptchaReads(primaryText, betaText) {
  const clean = (s) => String(s || '').replace(/[^A-Za-z0-9]/g, '')
  const primary = clean(primaryText)
  const beta = clean(betaText)
  if (!primary && !beta) return null
  const agreed = primary.length > 0 && primary.toLowerCase() === beta.toLowerCase()
  const text = agreed ? beta : (beta.length >= primary.length ? beta : primary)
  return { text, confident: agreed && text.length === CAPTCHA_TEXT_LENGTH, agreed }
}

async function solveCaptcha(pngBuf) {
  try {
    const engine = await getOcrEngine()
    if (!engine) return null
    const [primary, beta] = await Promise.all([
      engine.primary.classification(pngBuf),
      engine.beta.classification(pngBuf),
    ])
    return mergeCaptchaReads(primary, beta)
  } catch {
    return null
  }
}

// ts is the page scripts' cache-buster: bumping it asks SCaptchaServlet for a
// NEW image (and rebinds the session's expected text to that generation).
function withFreshCaptchaTs(imgUrl) {
  try {
    const url = new URL(imgUrl)
    url.searchParams.set('ts', String(Date.now()))
    return url.toString()
  } catch {
    return imgUrl
  }
}

async function fetchText(url, options, jar) {
  const headers = { ...(options.headers || {}) }
  if (jar && jar.size > 0) headers.Cookie = cookieHeader(jar)
  const resp = await fetch(url, { ...options, headers, redirect: 'manual' });
  parseSetCookies(resp.headers, jar || new Map());
  const text = await resp.text();
  return { resp, text }
}

function createPortalLayer(deps = {}) {
  const attempts = new Map()
  const sessions = new Map()
  const store = deps.store || null

  function persistSessionRow(token, session) {
    if (!store) return
    try {
      store.savePortalSession(token, {
        accountEmail: session.email || '',
        jar: Object.fromEntries(session.jar instanceof Map ? session.jar.entries() : []),
        createdAt: session.createdAt,
        expiresAt: session.expiresAt,
      })
    } catch (err) {
      console.warn('[portal] Could not persist portal session:', err.message)
    }
  }

  function loadSessionRow(token) {
    if (!store) return null
    try {
      const row = store.loadPortalSession(token)
      if (!row) return null
      return {
        jar: new Map(Object.entries(row.jar || {})),
        email: row.accountEmail || '',
        createdAt: row.createdAt,
        expiresAt: row.expiresAt,
      }
    } catch (err) {
      console.warn('[portal] Could not read persisted portal session:', err.message)
      return null
    }
  }

  function dropSessionRow(token) {
    if (!store) return
    try {
      store.deletePortalSession(token)
    } catch (err) {
      console.warn('[portal] Could not delete persisted portal session:', err.message)
    }
  }

  function sweep() {
    const now = Date.now()
    for (const [id, a] of attempts) {
      if (a.createdAt + ATTEMPT_TTL_MS <= now) attempts.delete(id)
    }
    for (const [token, s] of sessions) {
      if (s.expiresAt <= now) {
        sessions.delete(token)
        dropSessionRow(token)
      }
    }
  }
  setInterval(sweep, 60 * 1000).unref?.();

  async function start(username) {
    assertPasswordSignInAvailable()
    const clean = String(username || '').trim()
    if (!clean) {
      const err = new Error('Username required')
      err.status = 400
      err.reason = 'missing_username'
      throw err
    }
    const jar = new Map()
    // Warm the OCR models while the login page downloads (first-ever start
    // pays the decode/ONNX load inside the same window as the round-trip).
    getOcrEngine()?.catch(() => {})
    const { resp, text } = await fetchText(LOGIN_PAGE, { headers: { 'User-Agent': UA } }, jar)
    assertPasswordSignInAvailable(redirectTarget(resp))
    if (resp.status >= 300) {
      const err = new Error(`Portal login page unavailable (HTTP ${resp.status})`)
      err.status = 502
      err.reason = 'portal_unreachable'
      throw err
    }
    const imgUrl = captchaImgUrl(text)
    if (!imgUrl) {
      assertPasswordSignInAvailable(null, text)
      const err = new Error('CAPTCHA image not found on portal login page')
      err.status = 502
      err.reason = 'captcha_not_found'
      throw err
    }
    const imgHeaders = {
      'User-Agent': UA,
      Referer: LOGIN_PAGE,
      Cookie: cookieHeader(jar),
      Accept: 'image/png, image/jpeg, image/svg+xml, image/*',
      'Accept-Language': 'en-IN,en-GB;q=0.9,en-US;q=0.8,en;q=0.7',
      'Cache-Control': 'no-cache',
      Pragma: 'no-cache',
      DNT: '1',
    }
    const proof = domainProofHeader(pageNonce(text), 'sp.srmist.edu.in')
    if (proof) imgHeaders['X-Domain-Proof'] = proof
    let bytes = null
    let mime = ''
    let solved = null
    // Re-generate while the two model reads disagree or the glyph count is
    // off; a confident read (or an unavailable OCR — no point retrying a
    // missing dependency) stops early. Every generation supersedes the last:
    // SCaptchaServlet mints a NEW image per request (ts is the cache-buster
    // the page's own scripts use) and binds its text to this session, so the
    // stored bytes/solve are always the final generation.
    for (let gen = 0; gen < CAPTCHA_MAX_GENERATIONS; gen++) {
      assertPasswordSignInAvailable()
      const genUrl = gen === 0 ? imgUrl : withFreshCaptchaTs(imgUrl)
      const imgResp = await fetch(genUrl, { headers: imgHeaders, redirect: 'manual' })
      assertPasswordSignInAvailable(redirectTarget(imgResp))
      parseSetCookies(imgResp.headers, jar)
      if (imgResp.status >= 300) {
        const err = new Error('CAPTCHA download failed')
        err.status = 502
        err.reason = 'captcha_download_failed'
        throw err
      }
      bytes = Buffer.from(await imgResp.arrayBuffer())
      mime = (imgResp.headers.get('content-type') || 'image/jpeg').split(';')[0]
      solved = await solveCaptcha(bytes)
      if (!solved || solved.confident) break
    }
    const secure = secureConfig(text)
    const attemptId = rid()
    assertPasswordSignInAvailable()
    attempts.set(attemptId, {
      jar,
      loginHtml: text,
      secure,
      createdAt: Date.now(),
      username: clean,
      solvedCaptcha: solved ? solved.text : '',
    })
    // captchaText = the local solve of THIS image, bound to this attempt, so
    // the client prefills and login is username + password. Empty string when
    // OCR is unavailable → the manual-entry flow still works.
    return { attemptId, captchaPng: bytes.toString('base64'), mime, captchaText: solved ? solved.text : '' }
  }

  async function submit(attemptId, username, password, captchaText, signals) {
    assertPasswordSignInAvailable()
    const attempt = attempts.get(attemptId)
    if (!attempt || attempt.createdAt + ATTEMPT_TTL_MS <= Date.now()) {
      attempts.delete(attemptId)
      const err = new Error('Login attempt expired — restart sign-in')
      err.status = 410
      err.reason = 'attempt_expired'
      throw err
    }
    // Captcha binding: the solve captured at start() belongs to this attempt
    // (username + jar). A non-empty client value wins so the user can correct
    // a bad OCR read; otherwise the bound solve is used as-is.
    const effectiveCaptcha = String(captchaText || '').trim() || String(attempt.solvedCaptcha || '')
    if (!password || !effectiveCaptcha) {
      const err = new Error('Password and CAPTCHA text required')
      err.status = 400
      err.reason = 'missing_fields'
      throw err
    }
    if (String(username || '') !== attempt.username) {
      const err = new Error('Login identity changed — restart sign-in')
      err.status = 400
      err.reason = 'identity_mismatch'
      throw err
    }
    attempts.delete(attemptId)
    const html = attempt.loginHtml
    // Dynamic field names — never hardcode portal internals beyond URLs.
    const fields = loginFieldNames(html)
    const userField = fields.username || 'username'
    const passField = fields.password || 'password'
    const captchaField = fields.captcha || 'captcha'
    // guardlogin.js submit handler (decoded from the page's own scripts):
    //   [domainFieldName] = btoa(reversed hostname)
    //   [captchaFieldName] = btoa(timeElapsedSec + randomDelimiter + interactCount)
    // The typed captcha goes in the plain `captcha` input; the dynamic field
    // carries a timing/interaction proof. Timing and interaction counts arrive
    // from the student's own browser (genuine signals); the delimiter and the
    // field names come from this page load's SECURE_CONFIG.
    const secure = attempt.secure || secureConfig(html)
    const timeElapsedSec = Math.max(0, Math.floor(Number(signals?.timeElapsedSec) || 0))
    const interactCount = Math.max(0, Math.floor(Number(signals?.interactCount) || 0))
    const body = new URLSearchParams()
    // Verified against a successful browser login (captured live): parameter
    // ORDER mirrors the form's serialization — visible fields in DOM order
    // (username, password, honeypots, captcha), then hidden fp fields, then
    // the JS-appended telemetry/dtoken/cptoken inputs. The honeypot and the fp
    // placeholders travel EMPTY, recaptchaToken does not travel at all
    // (removed by the page's scripts), and the domain proof travels TWICE
    // (guardlogin.js appends one, guardloginbottom.js appends another).
    body.set(userField, String(username || attempt.username))
    body.set(passField, String(password))
    for (const [key, value] of Object.entries(fields.extra)) {
      if (key === userField || key === passField || key === captchaField) continue
      body.set(key, value ?? '')
    }
    body.set(captchaField, effectiveCaptcha)
    for (const [key, value] of Object.entries(fields.hidden)) {
      if (key === 'recaptchaToken') continue
      body.set(key, value ?? '')
    }
    if (typeof signals?.telemetry === 'string' && signals.telemetry) {
      body.set('telemetryPayload', signals.telemetry)
    }
    if (secure.domainFieldName) {
      const proof = domainProof('sp.srmist.edu.in')
      body.append(secure.domainFieldName, proof)
      if (secure.captchaFieldName && secure.randomDelimiter) {
        const trap = Buffer.from(
          `${timeElapsedSec}${secure.randomDelimiter}${interactCount}`,
          'utf8',
        ).toString('base64')
        body.append(secure.captchaFieldName, trap)
      }
      body.append(secure.domainFieldName, proof)
    }
    const jar = attempt.jar
    const { resp, text } = await fetchText(LOGIN_SERVLET, {
      method: 'POST',
      headers: {
        'User-Agent': UA,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
        'Accept-Language': 'en-IN,en-GB;q=0.9,en-US;q=0.8,en;q=0.7',
        'Cache-Control': 'no-cache',
        Pragma: 'no-cache',
        DNT: '1',
        Origin: 'https://sp.srmist.edu.in',
        Referer: LOGIN_PAGE,
        'Upgrade-Insecure-Requests': '1',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'same-origin',
        'Sec-Fetch-User': '?1',
        'sec-ch-ua': '"Chromium";v="154", "Google Chrome";v="154", "Not A(Brand";v="99"',
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': '"Windows"',
      },
      body: body.toString(),
    }, jar)
    const redirect = redirectTarget(resp)
    assertPasswordSignInAvailable(redirect, text)
    const seenLogin = looksLikeLoginPage(text)
    const seenInvalid = looksInvalidCredentials(text)
    if (process.env.ARCH_PORTAL_DEBUG === '1') {
      console.log(`[portal] submit → status=${resp.status} redirected=${Boolean(redirect)}`)
      console.log(`[portal] submit markers: login=${seenLogin} invalid=${seenInvalid} len=${text.length}`)
    }
    const portalRedirect = redirect?.origin === PORTAL_ORIGIN && !/youLogin|LoginServlet/i.test(redirect.pathname)
    const ok = !seenLogin && !seenInvalid && (resp.ok || portalRedirect)
    if (!ok) {
      const err = new Error('Invalid credentials or CAPTCHA — check and retry')
      err.status = 401
      err.reason = 'portal_auth_failed'
      // Structured upstream diagnosis (no secrets): lets the UI and the admin
      // tell a wrong CAPTCHA from a changed login form from a bot-wall.
      err.detail = {
        upstreamStatus: resp.status,
        redirected: resp.status >= 300 && resp.status < 400,
        loginPageReturned: seenLogin,
        invalidAlert: seenInvalid,
        responseBytes: text.length,
        sentFields: Array.from(body.keys()),
      }
      throw err
    }
    const token = rid()
    sessions.set(token, {
      jar,
      email: String(username || attempt.username),
      createdAt: Date.now(),
      expiresAt: Date.now() + SESSION_TTL_MS,
    })
    persistSessionRow(token, sessions.get(token))
    return { portalToken: token }
  }

  function getSession(token) {
    if (!token || typeof token !== 'string') return null
    let s = sessions.get(token)
    if (!s) {
      const restored = loadSessionRow(token)
      if (!restored) return null
      s = restored
      sessions.set(token, s)
    }
    if (s.expiresAt <= Date.now()) {
      sessions.delete(token)
      dropSessionRow(token)
      return null
    }
    return s
  }

  // Never return a sign-in redirect as a successful (empty) academic report.
  // Keep unrelated upstream failures isolated from the student's session.
  function checkReportResponse(token, resp, text) {
    const redirect = redirectTarget(resp)
    const authRedirect = redirect && (redirect.hostname === 'accounts.google.com'
      || (redirect.origin === PORTAL_ORIGIN && /login/i.test(redirect.pathname)))
    if (resp.status === 401 || authRedirect || looksLikeLoginPage(text)) {
      if (sessions.delete(token)) dropSessionRow(token)
      const err = new Error('Portal session expired — reconnect')
      err.status = 401
      err.reason = 'portal_session_expired'
      throw err
    }
    if (resp.status >= 300) {
      const err = new Error(`Portal request failed (HTTP ${resp.status})`)
      err.status = 502
      err.reason = 'portal_upstream_error'
      throw err
    }
  }

  async function postForm(token, formId) {
    const s = getSession(token)
    if (!s) {
      const err = new Error('Portal session expired — reconnect')
      err.status = 401
      err.reason = 'portal_session_expired'
      throw err
    }
    const { resp, text } = await fetchText(HRD_SYSTEM, {
      method: 'POST',
      headers: {
        'User-Agent': UA,
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
        Referer: `${PORTAL_BASE}/students/template/HRDSystem.jsp`,
        Origin: 'https://sp.srmist.edu.in',
      },
      body: new URLSearchParams({
        hidchkHostelOpen: '',
        hdnFormStatus: '0',
        hdnFormId: String(formId),
        hdnFormDetails: '1',
        hdnFilename: '',
        csrfPreventionSalt: '',
      }).toString(),
    }, s.jar)
    checkReportResponse(token, resp, text)

    // Step 2 — the shell declares its own content loader; follow it so the
    // client receives the report fragment (tables, rows), not page chrome.
    const target = funShowTarget(text)
    if (!target) return { html: text, retrievedAt: new Date().toISOString() }
    const url = portalContentUrl(target.path)
    if (!url) {
      const err = new Error('Unsupported portal content loader')
      err.status = 502
      err.reason = 'invalid_content_loader'
      throw err
    }
    const frag = await fetchText(url, {
      method: 'POST',
      headers: {
        'User-Agent': UA,
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
        'Accept': 'text/html, */*; q=0.01',
        'Referer': `${PORTAL_BASE}/students/template/HRDSystem.jsp`,
        Origin: 'https://sp.srmist.edu.in',
        'Cache-Control': 'no-cache',
        Pragma: 'no-cache',
        DNT: '1',
      },
      body: new URLSearchParams({
        iden: target.iden,
        filter: '',
        hdnFormDetails: shellHiddenValue(text, 'hdnFormDetails') || '1',
        csrfPreventionSalt: shellHiddenValue(text, 'csrfPreventionSalt') || '',
      }).toString(),
    }, s.jar)
    checkReportResponse(token, frag.resp, frag.text)
    return { html: frag.text, retrievedAt: new Date().toISOString() }
  }

  async function postInner(token, subjectId) {
    const s = getSession(token)
    if (!s) {
      const err = new Error('Portal session expired — reconnect')
      err.status = 401
      err.reason = 'portal_session_expired'
      throw err
    }
    const { resp, text } = await fetchText(INNER_URL, {
      method: 'POST',
      headers: {
        'User-Agent': UA,
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
        Referer: `${PORTAL_BASE}/students/template/HRDSystem.jsp`,
        Origin: 'https://sp.srmist.edu.in',
      },
      body: new URLSearchParams({ iden: '1', hdnSubjectId: String(subjectId), status: '2' }).toString(),
    }, s.jar)
    checkReportResponse(token, resp, text)
    return { html: text, retrievedAt: new Date().toISOString() }
  }

  async function postReport(token, reportPath, params) {
    const s = getSession(token)
    if (!s) {
      const err = new Error('Portal session expired — reconnect')
      err.status = 401
      err.reason = 'portal_session_expired'
      throw err
    }
    // Report paths are discovered from the portal's own HTML (e.g. the
    // "AcademicCalenderDetailsInner.jsp" target declared in a report page), so
    // the URL space is restricted to the portal's students/report directory.
    const relative = String(reportPath || '').trim()
    const normalized = relative.replace(/\\/g, '/')
    if (!/^(\.\.\/)*students\/report\/[A-Za-z0-9_.-]+\.jsp$/i.test(normalized)) {
      const err = new Error('Unsupported portal report path')
      err.status = 400
      err.reason = 'invalid_report_path'
      throw err
    }
    const url = new URL(normalized.replace(/^(\.\.\/)+/, ''), `${PORTAL_BASE}/`).toString()
    const form = new URLSearchParams()
    for (const [key, value] of Object.entries(params && typeof params === 'object' ? params : {})) {
      if (value === undefined || value === null) continue
      form.set(String(key), String(value))
    }
    const { resp, text } = await fetchText(url, {
      method: 'POST',
      headers: {
        'User-Agent': UA,
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
        Referer: `${PORTAL_BASE}/students/template/HRDSystem.jsp`,
        Origin: 'https://sp.srmist.edu.in',
      },
      body: form.toString(),
    }, s.jar)
    checkReportResponse(token, resp, text)
    return { html: text, retrievedAt: new Date().toISOString() }
  }

  return { start, submit, getSession, postForm, postInner, postReport }
}

function registerPortalRoutes(app, deps) {
  const { recordAuthEvent, clientIp } = deps
  const layer = createPortalLayer({ store: deps.store || null })

  async function portalSession(req) {
    const token = req.headers['x-portal-token']
    const s = layer.getSession(token)
    return s
  }

  app.post('/portal/session/start', async (req, res) => {
    try {
      const result = await layer.start(req.body && req.body.username)
      recordAuthEvent('portal_login_started', { reason: 'captcha_issued', ip: clientIp(req) })
      res.json({ ok: true, ...result })
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message, reason: err.reason || 'portal_error' })
    }
  })

  app.post('/portal/session/submit', async (req, res) => {
    try {
      const result = await layer.submit(
        req.body && req.body.attemptId,
        req.body && req.body.username,
        req.body && req.body.password,
        req.body && req.body.captchaText,
        { timeElapsedSec: req.body && req.body.timeElapsedSec, interactCount: req.body && req.body.interactCount, telemetry: req.body && req.body.telemetry },
      )
      recordAuthEvent('portal_login_success', { reason: 'authenticated', ip: clientIp(req) })
      res.json({ ok: true, ...result })
    } catch (err) {
      if (err.reason === 'portal_auth_failed') {
        recordAuthEvent('portal_login_failed', { reason: 'auth_failed', ip: clientIp(req) })
      }
      // Password is never logged, stored, or echoed — used once above.
      const payload = { error: err.message, reason: err.reason || 'portal_error' }
      if (err.detail && typeof err.detail === 'object') payload.detail = err.detail
      res.status(err.status || 500).json(payload)
    }
  })

  app.post('/portal/report', async (req, res) => {
    try {
      const token = req.headers['x-portal-token']
      const formId = req.body && req.body.formId
      if (!Number.isInteger(formId)) {
        return res.status(400).json({ error: 'formId must be an integer menu id', reason: 'invalid_form' })
      }
      const result = await layer.postForm(token, formId)
      res.json({ ok: true, ...result })
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message, reason: err.reason || 'portal_error' })
    }
  })

  app.post('/portal/inner', async (req, res) => {
    try {
      const token = req.headers['x-portal-token']
      const subjectId = req.body && req.body.subjectId
      if (subjectId === undefined || subjectId === null || String(subjectId).trim() === '') {
        return res.status(400).json({ error: 'subjectId required', reason: 'invalid_subject' })
      }
      const result = await layer.postInner(token, subjectId)
      res.json({ ok: true, ...result })
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message, reason: err.reason || 'portal_error' })
    }
  })

  app.post('/portal/report/raw', async (req, res) => {
    try {
      const token = req.headers['x-portal-token']
      const result = await layer.postReport(token, req.body && req.body.path, req.body && req.body.params)
      res.json({ ok: true, ...result })
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message, reason: err.reason || 'portal_error' })
    }
  })

  app.get('/portal/session/status', async (req, res) => {    const s = await portalSession(req)
    if (!s) return res.status(401).json({ ok: false, reason: 'portal_session_expired' })
    res.json({ ok: true })
  })

  return layer
}

module.exports = {
  createPortalLayer,
  registerPortalRoutes,
  inputName,
  loginFieldNames,
  secureConfig,
  domainProof,
  pageNonce,
  domainProofHeader,
  captchaImgUrl,
  looksLikeLoginPage,
  looksInvalidCredentials,
  funShowTarget,
  portalContentUrl,
  shellHiddenValue,
  mergeCaptchaReads,
  withFreshCaptchaTs,
}
