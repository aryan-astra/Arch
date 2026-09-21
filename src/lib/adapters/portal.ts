// Student Portal adapter — typed skeleton, NOT a working integration.
//
// Live recon (Sep 2026, owner-authorized browser session):
// - Login page: .../srmiststudentportal/students/loginManager/youLogin.jsp
//   with NetID textbox + password box + image CAPTCHA (blob URL, refresh
//   button) + Login button; posts to LoginServlet; failures raise an
//   assertive "Invalid credentials" alert. Six attempts with owner-supplied
//   passwords (including the desktop-verified one, both captcha cases) all
//   failed from the automated browser (navigator.webdriver=true) while the
//   same password works on a normal desktop: the portal rejects automation,
//   so recon-by-script is a dead end. Use a user-exported HAR or the
//   user-assisted product flow instead; never retry blindly (lockout risk).
// - CAPTCHA is mandatory on every login attempt (new image per load).
//   Product flow must stay user-assisted: show the image, user types text.
// - Post-login pages (attendance/marks JSPs) remain UNOBSERVED — this adapter
//   still refuses data calls until a real capture proves the parser.

import type { SourceSystem } from '../../domain/types'
import {
  SourceUnavailableError,
  type AdapterCapability,
  type Envelope,
  type SourceAdapter,
} from './types'

export const PORTAL_PARSER_VERSION = 'portal-adapter/0-unverified'

/** Endpoint names reported by prior HAR investigation (UNVERIFIED here). */
export const DOCUMENTED_ENDPOINTS = [
  'studentAttendanceDetails.jsp',
  'studentInternalMarkDetails.jsp',
  'studentInternalMarkDetailsInner.jsp',
] as const

export type PortalSessionState =
  | 'anonymous'
  | 'captcha-required'
  | 'authenticated'
  | 'credentials-invalid'

export interface PortalCaptchaChallenge {
  /** Opaque server-side handle for the partially completed auth attempt. */
  attemptId: string
  /** Image bytes (PNG/JPEG) to render for the user. Never logged. */
  image: Uint8Array
  mime: string
  issuedAt: string
}

export interface PortalCredentials {
  username: string
  /** Stored server-side only; see server credential vault design. */
  passwordRef: string
}

export class StudentPortalAdapter implements SourceAdapter {
  readonly system: SourceSystem = 'student-portal'
  readonly capabilities: AdapterCapability[] = ['attendance', 'marks']

  /** Flipped only after a real capture + fixture proves the parser. */
  readonly verified = false

  private session: PortalSessionState = 'anonymous'

  isAvailable(): boolean {
    return this.verified && this.session === 'authenticated'
  }

  sessionState(): PortalSessionState {
    return this.session
  }

  /** Begin login. Resolves to a user-assisted CAPTCHA challenge when required. */
  async beginLogin(
    _credentials: PortalCredentials,
  ): Promise<{ state: PortalSessionState; captcha?: PortalCaptchaChallenge }> {
    void _credentials
    throw new SourceUnavailableError(
      this.system,
      'portal integration is not implemented (no verified capture in repo)',
    )
  }

  /** Complete login with the user-supplied CAPTCHA text. */
  async submitCaptcha(
    _attemptId: string,
    _text: string,
  ): Promise<{ state: PortalSessionState }> {
    void _attemptId
    void _text
    throw new SourceUnavailableError(
      this.system,
      'portal integration is not implemented (no verified capture in repo)',
    )
  }

  async getAttendance(): Promise<Envelope<never>> {
    throw new SourceUnavailableError(
      this.system,
      'portal attendance parser is unverified — refusing to guess table shapes',
    )
  }

  async getMarks(): Promise<Envelope<never>> {
    throw new SourceUnavailableError(
      this.system,
      'portal marks parser is unverified — refusing to guess table shapes',
    )
  }
}
