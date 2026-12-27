/**
 * Errors of the `.myshopbackup` container. The code is what a screen shows; the message never contains backup content.
 *
 *   NOT_A_BACKUP         the file is not a MyShop backup at all (wrong signature)
 *   UNSUPPORTED_VERSION  a newer or unknown format, cipher or key-derivation: readable from the plain header, so it is
 *                        reported without a passphrase and without decrypting anything
 *   PASSPHRASE_REQUIRED  the backup is encrypted and no passphrase was given
 *   INVALID_PASSPHRASE   the key-check value does not match: the passphrase is wrong (nothing was decrypted)
 *   DAMAGED              the header or a chunk fails its integrity check, or the file is cut short or reordered
 */
export type BackupErrorCode = 'NOT_A_BACKUP' | 'UNSUPPORTED_VERSION' | 'PASSPHRASE_REQUIRED' | 'INVALID_PASSPHRASE' | 'DAMAGED';

export class BackupError extends Error {
  constructor(public code: BackupErrorCode, message: string, public detail?: Record<string, unknown>) {
    super(message);
    this.name = 'BackupError';
  }
}

export const MESSAGES: Record<BackupErrorCode, string> = {
  NOT_A_BACKUP: 'This file is not a MyShop backup.',
  UNSUPPORTED_VERSION: 'This backup was made by a newer or unknown version of MyShop and cannot be opened by this one.',
  PASSPHRASE_REQUIRED: 'This backup is encrypted. Enter its passphrase.',
  INVALID_PASSPHRASE: 'The passphrase is wrong. The backup was not opened.',
  DAMAGED: 'This backup is damaged or incomplete and cannot be trusted.',
};

export const fail = (code: BackupErrorCode, detail?: Record<string, unknown>): never => {
  throw new BackupError(code, MESSAGES[code], detail);
};
