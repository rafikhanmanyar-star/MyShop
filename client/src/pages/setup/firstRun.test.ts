import { describe, expect, it } from 'vitest';
import { passwordStrength, validateStep, type WizardData } from './firstRun';

const d = (over: Partial<WizardData> = {}): WizardData => ({
  shopName: 'Karim General Store', phone: '', address: '', currency: 'PKR', timezone: 'Asia/Karachi', taxId: '',
  ownerName: 'Abdul Karim', username: 'karim', password: 'correct horse 42', password2: 'correct horse 42',
  paperWidth: '80', printerName: '', header: '', footer: '', start: 'fresh', ...over,
});

describe('first-run wizard checks (WP-04)', () => {
  it('Shop needs a name', () => {
    expect(validateStep('Shop', d({ shopName: '  ' }))).toEqual({ shopName: 'Enter the shop name.' });
    expect(validateStep('Shop', d())).toEqual({});
  });
  it('Owner: name, username rule, 8+ character password typed twice', () => {
    expect(validateStep('Owner', d())).toEqual({});
    expect(Object.keys(validateStep('Owner', d({ ownerName: '', username: 'a b', password: 'short', password2: 'short' })))).toEqual(['ownerName', 'username', 'password']);
    expect(validateStep('Owner', d({ password2: 'different 42' }))).toEqual({ password2: 'The two passwords are different.' });
  });
  it('the other steps have no required fields', () => {
    expect(validateStep('Receipt', d({ header: '', footer: '' }))).toEqual({});
    expect(validateStep('Data', d())).toEqual({});
  });
  it('password strength is a hint', () => {
    expect(passwordStrength('short')).toBe('weak');
    expect(passwordStrength('abcdefgh')).toBe('fair');
    expect(passwordStrength('abcdefgh12')).toBe('good');
    expect(passwordStrength('Abcdefgh12!xyz')).toBe('strong');
  });
});
