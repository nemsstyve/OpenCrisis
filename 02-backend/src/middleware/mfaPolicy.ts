/**
 * Politique MFA par tenant.
 *
 * Fonction pure : aucun accès DB, aucun effet de bord.
 * Une politique inconnue entraîne un refus.
 */
export function isTenantMfaSatisfied(
  mfaRequired: boolean | null | undefined,
  enabledAt: Date | null | undefined,
): boolean {
  if (mfaRequired === false) {
    return true;
  }

  if (mfaRequired !== true) {
    return false;
  }

  return enabledAt instanceof Date &&
    Number.isFinite(enabledAt.getTime());
}

/**
 * Controle MFA lie a une session authentifiee.
 *
 * La preuve doit etre etablie cote serveur et persistee
 * dans AuthSession.mfaVerifiedAt.
 *
 * Cette fonction ne valide ni le JWT ni les permissions :
 * ces controles restent obligatoires en amont.
 */
export function isSessionMfaSatisfied(
  mfaRequired: boolean | null | undefined,
  enabledAt: Date | null | undefined,
  mfaVerifiedAt: Date | null | undefined,
): boolean {
  if (mfaRequired === false) return true;
  if (mfaRequired !== true) return false;

  if (!(enabledAt instanceof Date)) return false;
  if (!(mfaVerifiedAt instanceof Date)) return false;

  const enabledTime = enabledAt.getTime();
  const verifiedTime = mfaVerifiedAt.getTime();

  if (!Number.isFinite(enabledTime)) return false;
  if (!Number.isFinite(verifiedTime)) return false;

  // Une preuve anterieure a l'activation TOTP ne suffit pas.
  return verifiedTime >= enabledTime;
}
