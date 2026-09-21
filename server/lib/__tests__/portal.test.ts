import { describe, expect, it } from 'vitest'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const portal = require('../portal.cjs') as {
  inputName: (html: string, re: RegExp) => string | null
  captchaImgUrl: (html: string) => string | null
  looksLikeLoginPage: (html: string) => boolean
  looksInvalidCredentials: (html: string) => boolean
}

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
})
