/**
 * Audit E12 (client): in Simple and Network a picture is loaded from this PC or the LAN only. A remote /uploads
 * address is served from the local /uploads; any other remote picture is not loaded. Cloud unchanged.
 */
import { describe, expect, it, vi } from 'vitest';

const ed = vi.hoisted(() => ({ standalone: true }));
vi.mock('./edition', () => ({ get IS_STANDALONE() { return ed.standalone; } }));

import { getFullImageUrl } from './apiUrl';

describe('getFullImageUrl by edition', () => {
  it('offline: remote /uploads → local; other remote pictures not loaded; local and LAN kept', () => {
    ed.standalone = true;
    const local = getFullImageUrl('/uploads/product/a.jpg')!;
    expect(getFullImageUrl('https://myshop-api-9pd4.onrender.com/uploads/product/a.jpg')).toBe(local);
    expect(getFullImageUrl('https://cdn.example.com/pic.png')).toBeUndefined();
    expect(getFullImageUrl('http://192.168.1.20:3001/uploads/x.jpg')).toBe('http://192.168.1.20:3001/uploads/x.jpg');
    expect(getFullImageUrl('http://127.0.0.1:3001/uploads/x.jpg')).toBe('http://127.0.0.1:3001/uploads/x.jpg');
    expect(getFullImageUrl('data:image/png;base64,AA')).toBe('data:image/png;base64,AA');
  });
  it('cloud: remote pictures kept as they are', () => {
    ed.standalone = false;
    expect(getFullImageUrl('https://cdn.example.com/pic.png')).toBe('https://cdn.example.com/pic.png');
  });
});
