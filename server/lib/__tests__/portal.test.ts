import { describe, expect, it } from 'vitest'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const portal = require('../portal.cjs') as {
  inputName: (html: string, re: RegExp) => string | null
  loginFieldNames: (html: string) => {
    username: string | null
    password: string | null
    captcha: string | null
    hidden: Record<string, string>
    extra: Record<string, string>
  }
  secureConfig: (html: string) => {
    captchaText: string
    captchaFieldName: string
    domainFieldName: string
    randomDelimiter: string
  }
  domainProof: (hostname: string) => string
  pageNonce: (html: string) => string
  domainProofHeader: (nonce: string, hostname: string) => string | null
  captchaImgUrl: (html: string) => string | null
  looksLikeLoginPage: (html: string) => boolean
  looksInvalidCredentials: (html: string) => boolean
  funShowTarget: (html: string) => { iden: string; path: string } | null
  shellHiddenValue: (html: string, id: string) => string
  mergeCaptchaReads: (primary: string, beta: string) => {
    text: string
    confident: boolean
    agreed: boolean
  } | null
  withFreshCaptchaTs: (imgUrl: string) => string
}

// Sanitized shape of the live login page (field names/values fictitious).
const LOGIN_HTML = `<html><body><form id="login_form" action="/srmiststudentportal/LoginServlet">
<input type="text" name="username" placeholder="NetID">
<input type="password" name="password" placeholder="Password">
<input type="text" id="ph_abc123" name="ph_abc123" tabindex="-1" autocomplete="off">
<input type="text" name="captcha" placeholder="Captcha" maxlength="8">
<input type="hidden" id="fpNonce" value="6cccb57d-d9b1-40f4-9631-238942895096"/>
<input type="hidden" name="fpPayload" id="fpPayload" />
<input type="hidden" name="fpToken" id="fpToken"/>
<input type="hidden" id="recaptchaToken" name="recaptchaToken" />
<img id="secure_captcha" data-src="/srmiststudentportal/SCaptchaServlet?ts=1&token=abc" alt="Captcha">
</form>
<script>window.SECURE_CONFIG.captchaText = 'aB1cD2'; window.SECURE_CONFIG.captchaFieldName = 'cptoken_9f8e7d'; window.SECURE_CONFIG.domainFieldName = 'dtoken_123abc'; window.SECURE_CONFIG.randomDelimiter = '77x9';</script>
</body></html>`

describe('portal login helpers', () => {
  it('extracts dynamic field names near labels', () => {
    const html = '<form><label>NetID</label><input type="text" name="userNetId"><label>Password</label><input type="password" name="passWord"><label>Captcha</label><input name="capText"><img src="/captcha.jpg"></form>'
    expect(portal.inputName(html, /NetID/i)).toBe('userNetId')
    expect(portal.inputName(html, /Password/i)).toBe('passWord')
    expect(portal.inputName(html, /Captcha/i)).toBe('capText')
    expect(portal.inputName(html, /Nope/i)).toBeNull()
  })

  it('resolves captcha image urls', () => {
    expect(portal.captchaImgUrl('<img alt="captcha" src="/cap.jpg">')).toBe(
      'https://sp.srmist.edu.in/cap.jpg',
    )
    expect(portal.captchaImgUrl('<img src="https://x.test/c.png">')).toBeNull()
    expect(portal.captchaImgUrl('<p>none</p>')).toBeNull()
  })

  it('detects login pages and auth failures', () => {
    expect(portal.looksLikeLoginPage('<form>NetID (without stuff</form>')).toBe(true)
    expect(portal.looksLikeLoginPage('<div>Dashboard</div>')).toBe(false)
    expect(portal.looksInvalidCredentials('<div>Invalid credentials</div>')).toBe(true)
    expect(portal.looksInvalidCredentials('<div>Welcome</div>')).toBe(false)
  })

  it('discovers login fields from input semantics, not labels', () => {
    const fields = portal.loginFieldNames(LOGIN_HTML)
    expect(fields.username).toBe('username')
    expect(fields.password).toBe('password')
    expect(fields.captcha).toBe('captcha')
    expect(fields.hidden).toMatchObject({ fpPayload: '', fpToken: '', recaptchaToken: '' })
    expect(fields.extra).toMatchObject({ username: '', ph_abc123: '', captcha: '' })
  })

  it('reads the page-embedded secure config for dynamic submit fields', () => {
    const secure = portal.secureConfig(LOGIN_HTML)
    expect(secure).toMatchObject({
      captchaText: 'aB1cD2',
      captchaFieldName: 'cptoken_9f8e7d',
      domainFieldName: 'dtoken_123abc',
      randomDelimiter: '77x9',
    })
    expect(portal.secureConfig('<html></html>')).toMatchObject({
      captchaText: '',
      captchaFieldName: '',
      domainFieldName: '',
      randomDelimiter: '',
    })
  })

  it('builds the reversed-host domain proof like the page script', () => {
    const expected = Buffer.from('sp.srmist.edu.in'.split('').reverse().join('')).toString('base64')
    expect(portal.domainProof('sp.srmist.edu.in')).toBe(expected)
  })

  it('reads the page nonce and builds the image proof header', () => {
    expect(portal.pageNonce(LOGIN_HTML)).toBe('6cccb57d-d9b1-40f4-9631-238942895096')
    expect(portal.pageNonce('<html></html>')).toBe('')
    const header = portal.domainProofHeader('6cccb57d-d9b1-40f4-9631-238942895096', 'sp.srmist.edu.in')
    expect(header).toBe(
      Buffer.from('6cccb57d-d9b1-40f4-9631-238942895096:sp.srmist.edu.in').toString('base64'),
    )
    expect(portal.domainProofHeader('', 'sp.srmist.edu.in')).toBeNull()
  })

  it('resolves the captcha image from its data-src attribute', () => {
    expect(portal.captchaImgUrl(LOGIN_HTML)).toBe(
      'https://sp.srmist.edu.in/srmiststudentportal/SCaptchaServlet?ts=1&token=abc',
    )
  })

  it('prefers the SECURE_CONFIG nonce for X-Domain-Proof (live capture shape)', () => {
    // Live page: object-literal nonce is what the page's own captcha XHR uses;
    // the fpNonce input is a DIFFERENT uuid and must not win.
    const live = `<script>window.SECURE_CONFIG = { hiddenDomain: 'x', nonce: 'd3a77cae-38ba-406c-8b33-05aca253c8ff' };</script>
      <input type="hidden" id="fpNonce" value="d8a6ed7c-2657-49a5-bbd5-e163c304711e"/>`
    expect(portal.pageNonce(live)).toBe('d3a77cae-38ba-406c-8b33-05aca253c8ff')
    expect(portal.pageNonce(LOGIN_HTML)).toBe('6cccb57d-d9b1-40f4-9631-238942895096')
  })

  it('discovers the shell content loader (funShow) and its hidden inputs', () => {
    const shell = `$("#hidchkHostelOpen").val(''); funShow(9, '../../students/report/studentAttendanceDetails.jsp'); });
      <input type="hidden" id="hdnFormDetails" name="hdnFormDetails" value="1">
      <input type="hidden" name="csrfPreventionSalt" id="csrfPreventionSalt" value=""/>`
    expect(portal.funShowTarget(shell)).toEqual({
      iden: '9',
      path: '../../students/report/studentAttendanceDetails.jsp',
    })
    expect(portal.shellHiddenValue(shell, 'hdnFormDetails')).toBe('1')
    expect(portal.shellHiddenValue(shell, 'csrfPreventionSalt')).toBe('')
    expect(portal.funShowTarget('<div>plain page, no loader</div>')).toBeNull()
    // Only same-directory report paths are accepted by the caller's allowlist.
    expect(portal.funShowTarget(`funShow(3, 'https://evil.example/x.jsp')`)).toEqual({
      iden: '3',
      path: 'https://evil.example/x.jsp',
    })
  })

  it('merges dual-model captcha reads into a confident solve', () => {
    // Agreed at the observed 6 glyphs → confident, beta read wins the tie.
    expect(portal.mergeCaptchaReads('qbaz77', 'qbaz77')).toEqual({
      text: 'qbaz77',
      confident: true,
      agreed: true,
    })
    // Agreed but short (the measured digit-drop read) → keep retrying.
    expect(portal.mergeCaptchaReads('2cwj7', '2cwj7')).toMatchObject({
      confident: false,
      agreed: true,
    })
    // Disagreement → not confident; the longer read survives as fallback.
    expect(portal.mergeCaptchaReads('2cwj7', '2cw7j7')).toEqual({
      text: '2cw7j7',
      confident: false,
      agreed: false,
    })
    // One empty read still yields a usable fallback.
    expect(portal.mergeCaptchaReads('qba77', '')).toMatchObject({ text: 'qba77' })
    expect(portal.mergeCaptchaReads('', 'qba77')).toMatchObject({ text: 'qba77' })
    expect(portal.mergeCaptchaReads('', '')).toBeNull()
    // Non-alphanumeric noise from exotic images never reaches the attempt.
    expect(portal.mergeCaptchaReads('qB!Az77', 'qBAz77')).toMatchObject({ text: 'qBAz77' })
  })

  it('cache-busters captcha image urls for regeneration', () => {
    const fresh = portal.withFreshCaptchaTs('https://sp.srmist.edu.in/cap.png?ts=1&token=abc')
    expect(fresh).toMatch(/^https:\/\/sp\.srmist\.edu\.in\/cap\.png\?ts=\d{13}&token=abc$/)
    expect(portal.withFreshCaptchaTs('not a url')).toBe('not a url')
  })
})
