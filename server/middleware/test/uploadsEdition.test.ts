/**
 * Audit E12: Simple and Network store and serve pictures on this PC only. A remote uploads setting
 * (REMOTE_UPLOADS_ORIGIN, or RENDER_API_URL with a render database) is ignored there; Cloud keeps the fallback.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const ed = vi.hoisted(() => ({ offline: true }));
vi.mock('../../config/edition.js', () => ({ isOffline: () => ed.offline }));

import { remoteUploadsOriginForEdition } from '../uploadsMiddleware.js';

const saved = { ...process.env };
afterEach(() => { process.env = { ...saved }; });

describe('remote uploads origin by edition', () => {
  it('offline editions ignore every remote setting', () => {
    ed.offline = true;
    process.env.REMOTE_UPLOADS_ORIGIN = 'https://myshop-api-9pd4.onrender.com';
    expect(remoteUploadsOriginForEdition()).toBeUndefined();
    delete process.env.REMOTE_UPLOADS_ORIGIN;
    process.env.NODE_ENV = 'development';
    process.env.DATABASE_URL = 'postgres://x@dpg-x.render.com/db';
    process.env.RENDER_API_URL = 'https://example.onrender.com/api';
    expect(remoteUploadsOriginForEdition()).toBeUndefined();
  });

  it('cloud keeps its configured fallback', () => {
    ed.offline = false;
    process.env.REMOTE_UPLOADS_ORIGIN = 'https://uploads.example.com/';
    expect(remoteUploadsOriginForEdition()).toBe('https://uploads.example.com');
  });
});
