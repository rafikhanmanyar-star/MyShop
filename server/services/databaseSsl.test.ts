import { describe, expect, it } from 'vitest';
import { shouldUsePgSsl } from './databaseService.js';

const LOCAL = 'postgres://myshop_app@127.0.0.1:5432/myshop_local';
const RENDER = 'postgres://u:p@dpg-x-a.oregon-postgres.render.com/db';

describe('shouldUsePgSsl', () => {
  it('keeps the cloud rules', () => {
    expect(shouldUsePgSsl(LOCAL, { NODE_ENV: 'production' })).toBe(true);
    expect(shouldUsePgSsl(LOCAL, { NODE_ENV: 'staging' })).toBe(true);
    expect(shouldUsePgSsl(RENDER, { NODE_ENV: 'development' })).toBe(true);
    expect(shouldUsePgSsl(LOCAL, { NODE_ENV: 'development' })).toBe(false);
  });
  it('never uses SSL offline, even with NODE_ENV=production', () => {
    for (const edition of ['simple', 'network', 'standalone']) {
      expect(shouldUsePgSsl(LOCAL, { MYSHOP_EDITION: edition, NODE_ENV: 'production' })).toBe(false);
    }
  });
});
