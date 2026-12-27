import { editionRouter } from '../editionRouter.js';
import { IS_STANDALONE, hasFeature } from '../../config/edition.js';
import { getAuthService as offlineAuth } from '../../services/offlineAuthService.js';
import express from 'express';
import { getAuthService } from '../../services/authService.js';

const router = editionRouter('auth');

router.post('/login', async (req, res) => {
  try {
    const { username, password, org_id: orgId, pos_client: posClientRaw } = req.body;

    if (!username || !password) {
      return res.status(400).json({ error: 'Username and password are required' });
    }

    const posClient = posClientRaw === true || posClientRaw === 'true' || posClientRaw === 1;
    if (!IS_STANDALONE && (typeof orgId !== 'string' || !orgId.trim())) return res.status(401).json({ error: 'Invalid sign-in' });
    const result = IS_STANDALONE
      ? await offlineAuth().login({ username, password, posClient, device: (req as any).device ?? null, lan: hasFeature('lanPairing') })
      : await getAuthService().login({ username, password, orgId, posClient });
    res.json(result);
  } catch (error: any) {
    console.error('[Auth] Login error:', error.message);
    const msg = error?.message || '';
    const isAlreadyLoggedIn = msg.includes('Already logged in');
    const isPosTerminalLimit =
      msg.includes('No POS terminals are configured') || msg.includes('All POS terminals are in use');
    const status = isPosTerminalLimit ? 403 : isAlreadyLoggedIn ? 409 : 401;
    res.status(status).json({ error: status === 401 ? "Invalid sign-in" : msg });
  }
});

router.post('/logout', async (req: any, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token) {
      return res.status(401).json({ error: 'No token provided' });
    }

    const jwt = await import('jsonwebtoken');
    const decoded: any = jwt.default.verify(token, process.env.JWT_SECRET!);
    if (typeof decoded?.userId !== 'string' || !decoded.userId ||
        typeof decoded.tenantId !== 'string' || !decoded.tenantId || decoded.type || decoded.scope) {
      return res.status(401).json({ error: 'Invalid session' });
    }
    if (IS_STANDALONE) await offlineAuth().logout(decoded.userId, decoded.tenantId);
    else await getAuthService().logout(decoded.userId, decoded.tenantId, token);
    res.json({ success: true, message: 'Logged out successfully' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

export default router;
