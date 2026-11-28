/**
 * The dashboard is driven entirely by the server environment: when ADMIN_TOKEN is set the UI is
 * read-only (there is no browser-side token to unlock it); otherwise every control is open.
 */
export function isAdminLocked(adminRequired: boolean | undefined): boolean {
  return adminRequired === true;
}
