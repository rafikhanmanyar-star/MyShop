/** WP-04 first-run wizard: steps and the per-step checks (the server checks the same rules again). */
export const STEPS = ['Shop', 'Owner', 'Receipt', 'Data', 'Done'] as const;
export type WizardStep = (typeof STEPS)[number];

export interface WizardData {
  shopName: string;
  phone: string;
  address: string;
  currency: string;
  timezone: string;
  taxId: string;
  ownerName: string;
  username: string;
  password: string;
  password2: string;
  paperWidth: '58' | '80';
  printerName: string;
  header: string;
  footer: string;
  start: 'fresh' | 'excel';
}

/** Errors by field for this step; empty when the step may continue. */
export function validateStep(step: WizardStep, d: WizardData): Record<string, string> {
  const e: Record<string, string> = {};
  if (step === 'Shop') {
    if (!d.shopName.trim()) e.shopName = 'Enter the shop name.';
  }
  if (step === 'Owner') {
    if (!d.ownerName.trim()) e.ownerName = "Enter the owner's name.";
    if (!/^[A-Za-z0-9._-]{3,32}$/.test(d.username.trim())) e.username = 'Username: 3 to 32 letters, numbers, dots, dashes or underscores.';
    if (d.password.length < 8) e.password = 'Password: at least 8 characters.';
    else if (d.password !== d.password2) e.password2 = 'The two passwords are different.';
  }
  return e;
}

/** A plain hint, not a rule: length and variety. */
export function passwordStrength(pw: string): 'weak' | 'fair' | 'good' | 'strong' {
  const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(pw)).length;
  if (pw.length < 8) return 'weak';
  if (pw.length >= 14 && kinds >= 3) return 'strong';
  if (pw.length >= 10 && kinds >= 2) return 'good';
  return 'fair';
}
