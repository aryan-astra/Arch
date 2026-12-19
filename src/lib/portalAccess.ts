import access from '../data/portal-access.json'

export const portalUrl = access.url
export const googleOnlyFrom = Date.parse(access.googleOnlyFrom)

export function requirePortalPasswordSupport() {
  if (Date.now() >= googleOnlyFrom) {
    throw new Error('Open the Student Portal to sign in with your SRMIST Google account. [portal_google_required]')
  }
}
