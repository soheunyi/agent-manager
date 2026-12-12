export const AGY_AUTH_UNAVAILABLE = "agy: silent sign-in could not complete";

export function isAgyAuthUnavailable(reason: string | null | undefined): boolean {
  return reason === AGY_AUTH_UNAVAILABLE || (reason?.startsWith(`${AGY_AUTH_UNAVAILABLE} (source:`) ?? false);
}

export const AGY_AUTH_CHECK = "Antigravity could not verify sign-in. If this persists, check your connection and run `agy` to see whether it asks you to sign in.";
