import { describe, expect, it } from 'vitest';
import { isRemoteDatabaseUrl, readEdition, readMode, resolveBindHost } from './edition.js';

describe('readEdition', () => {
  it('defaults to cloud', () => {
    expect(readEdition({})).toBe('cloud');
    expect(readEdition({ MYSHOP_EDITION: '' })).toBe('cloud');
    expect(readEdition({ MYSHOP_EDITION: 'bogus' })).toBe('cloud');
  });
  it('parses the three editions case-insensitively', () => {
    expect(readEdition({ MYSHOP_EDITION: 'simple' })).toBe('simple');
    expect(readEdition({ MYSHOP_EDITION: ' Network ' })).toBe('network');
    expect(readEdition({ MYSHOP_EDITION: 'CLOUD' })).toBe('cloud');
  });
  it('maps legacy standalone to simple', () => {
    expect(readEdition({ MYSHOP_EDITION: 'standalone' })).toBe('simple');
  });
});

describe('readMode', () => {
  it('derives the default mode from the edition', () => {
    expect(readMode({})).toBe('cloud');
    expect(readMode({ MYSHOP_EDITION: 'simple' })).toBe('simple');
    expect(readMode({ MYSHOP_EDITION: 'network' })).toBe('network-main');
  });
  it('accepts a mode that matches the edition and ignores one that does not', () => {
    expect(readMode({ MYSHOP_EDITION: 'network', MYSHOP_MODE: 'network-terminal' })).toBe('network-terminal');
    expect(readMode({ MYSHOP_EDITION: 'simple', MYSHOP_MODE: 'network-main' })).toBe('simple');
    expect(readMode({ MYSHOP_EDITION: 'cloud', MYSHOP_MODE: 'simple' })).toBe('cloud');
  });
});

describe('resolveBindHost', () => {
  it('binds 0.0.0.0 in cloud and loopback offline', () => {
    expect(resolveBindHost({})).toBe('0.0.0.0');
    expect(resolveBindHost({ MYSHOP_EDITION: 'simple' })).toBe('127.0.0.1');
    expect(resolveBindHost({ MYSHOP_EDITION: 'network' })).toBe('127.0.0.1');
  });
  it('honours MYSHOP_BIND_HOST', () => {
    expect(resolveBindHost({ MYSHOP_EDITION: 'network', MYSHOP_BIND_HOST: '0.0.0.0' })).toBe('0.0.0.0');
  });
});

describe('isRemoteDatabaseUrl', () => {
  it('flags hosted providers', () => {
    expect(isRemoteDatabaseUrl('postgres://u:p@dpg-x.oregon-postgres.render.com/db')).toBe(true);
    expect(isRemoteDatabaseUrl('postgres://u:p@db.abc.supabase.co:5432/db')).toBe(true);
    expect(isRemoteDatabaseUrl('postgres://u:p@x.rds.amazonaws.com/db')).toBe(true);
    expect(isRemoteDatabaseUrl('postgres://u:p@ep-x.neon.tech/db')).toBe(true);
  });
  it('allows local and sqlite URLs', () => {
    expect(isRemoteDatabaseUrl(undefined)).toBe(false);
    expect(isRemoteDatabaseUrl('sqlite:./dev.db')).toBe(false);
    expect(isRemoteDatabaseUrl('postgres://myshop_app@127.0.0.1:5433/myshop_local')).toBe(false);
    expect(isRemoteDatabaseUrl('not a url')).toBe(false);
  });
});
