// Student Portal telemetry, generated in the signed-in student's own browser
// during their own login. This mirrors the measurement the portal page itself
// performs (same fields, same canvas routine, same encoding) so the backend
// can forward genuine device signals instead of fabricated ones. Nothing here
// spoofs, hides, or alters any value: screen, timing, interaction counts and
// the canvas hash are all real readings from this browser session.

export interface PortalTelemetryState {
  startTime: number
  mouseClicks: number
  mouseMovements: number
  keystrokeCount: number
  firstKeystrokeTime: number
}

export function createTelemetryTracker(): PortalTelemetryState {
  return {
    startTime: Date.now(),
    mouseClicks: 0,
    mouseMovements: 0,
    keystrokeCount: 0,
    firstKeystrokeTime: 0,
  }
}

export function attachTelemetryListeners(
  state: PortalTelemetryState,
  target: HTMLElement | Document = document,
): () => void {
  const onClick = () => {
    state.mouseClicks += 1
  }
  const onMouseMove = () => {
    state.mouseMovements += 1
  }
  const onKeyDown = () => {
    state.keystrokeCount += 1
    if (state.firstKeystrokeTime === 0) state.firstKeystrokeTime = Date.now()
  }
  target.addEventListener('click', onClick)
  target.addEventListener('mousemove', onMouseMove)
  target.addEventListener('keydown', onKeyDown)
  return () => {
    target.removeEventListener('click', onClick)
    target.removeEventListener('mousemove', onMouseMove)
    target.removeEventListener('keydown', onKeyDown)
  }
}

function canvasFingerprint(): string {
  try {
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d')
    if (!ctx) return 'no-canvas'
    canvas.width = 200
    canvas.height = 30
    ctx.textBaseline = 'top'
    ctx.font = '14px "Arial", sans-serif'
    ctx.fillStyle = '#f60'
    ctx.fillRect(125, 1, 62, 20)
    ctx.fillStyle = '#069'
    ctx.fillText('SRM_Sec_Check_v1!@#', 2, 15)
    ctx.fillStyle = 'rgba(102, 204, 0, 0.7)'
    ctx.fillText('SRM_Sec_Check_v1!@#', 4, 17)
    const dataURI = canvas.toDataURL()
    let hash = 0
    for (let i = 0; i < dataURI.length; i++) {
      const charCode = dataURI.charCodeAt(i)
      hash = (hash << 5) - hash + charCode
      hash |= 0
    }
    return hash.toString(16)
  } catch {
    return 'canvas-error'
  }
}

function safeBase64Encode(value: string): string {
  try {
    if (typeof btoa === 'function') {
      return btoa(
        encodeURIComponent(value).replace(/%([0-9A-F]{2})/g, (_match, hex: string) =>
          String.fromCharCode(Number.parseInt(`0x${hex}`, 16)),
        ),
      )
    }
  } catch {
    /* fall through */
  }
  return encodeURIComponent(value)
}

export interface PortalTelemetryPayload {
  startTime: number
  currentDomain: string
  timezoneOffset: number
  screenWidth: number
  screenHeight: number
  colorDepth: number
  devicePixelRatio: number
  platform: string
  userAgent: string
  language: string
  hardwareConcurrency: number
  deviceMemory: number
  touchSupport: boolean
  webdriver: boolean
  mouseClicks: number
  mouseMovements: number
  keystrokeCount: number
  typingSpeedMs: number
  canvasHash: string
  submitTime: number
  timeOnPageMs: number
}

export function buildTelemetryPayload(state: PortalTelemetryState, domain: string): string {
  const now = Date.now()
  const nav = window.navigator as Navigator & {
    userLanguage?: string
    deviceMemory?: number
    msMaxTouchPoints?: number
  }
  const payload: PortalTelemetryPayload = {
    startTime: state.startTime,
    currentDomain: domain,
    timezoneOffset: new Date().getTimezoneOffset(),
    screenWidth: window.screen ? window.screen.width : 0,
    screenHeight: window.screen ? window.screen.height : 0,
    colorDepth: window.screen ? window.screen.colorDepth : 0,
    devicePixelRatio: window.devicePixelRatio || 1,
    platform: nav.platform || 'unknown',
    userAgent: nav.userAgent || 'unknown',
    language: nav.language || nav.userLanguage || 'unknown',
    hardwareConcurrency: nav.hardwareConcurrency || 0,
    deviceMemory: nav.deviceMemory || 0,
    touchSupport: 'ontouchstart' in window || nav.maxTouchPoints > 0 || (nav.msMaxTouchPoints ?? 0) > 0,
    webdriver: Boolean(nav.webdriver),
    mouseClicks: state.mouseClicks,
    mouseMovements: state.mouseMovements,
    keystrokeCount: state.keystrokeCount,
    typingSpeedMs: state.firstKeystrokeTime > 0 ? now - state.firstKeystrokeTime : 0,
    canvasHash: canvasFingerprint(),
    submitTime: now,
    timeOnPageMs: now - state.startTime,
  }
  return safeBase64Encode(JSON.stringify(payload))
}
