import path from 'node:path';
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import { isOffline } from '../config/edition.js';

function resolveRemoteUploadsOrigin(): string | undefined {
    const explicit = process.env.REMOTE_UPLOADS_ORIGIN?.trim();
    if (explicit) return explicit.replace(/\/$/, '');

    // Local API + Render Postgres: files usually live on the deployed API disk.
    if (
        process.env.NODE_ENV !== 'production' &&
        process.env.DATABASE_URL?.includes('render.com')
    ) {
        const fromEnv = process.env.RENDER_API_URL?.trim();
        if (fromEnv) return fromEnv.replace(/\/$/, '').replace(/\/api$/, '');
        return 'https://myshop-api-9pd4.onrender.com';
    }

    return undefined;
}

/**
 * The remote fallback origin for this edition. Simple and Network store and serve pictures on this PC only (brief §3:
 * REMOTE_UPLOADS_ORIGIN unset offline; audit E12): any remote setting is ignored there, whatever it says.
 */
export function remoteUploadsOriginForEdition(): string | undefined {
    const configured = resolveRemoteUploadsOrigin();
    if (!configured) return undefined;
    if (isOffline()) {
        console.warn('📂 Remote uploads setting ignored: this edition stores and serves pictures on this PC only.');
        return undefined;
    }
    return configured;
}

/**
 * Serves /uploads from local disk. Cloud only: when a file is missing and a remote origin is configured, fetches the
 * same path from the remote API (e.g. Render) so local dev works with a cloud DB. Offline editions never do.
 */
export function createUploadsMiddleware(uploadsPath: string) {
    const remoteOrigin = remoteUploadsOriginForEdition();

    if (remoteOrigin) {
        console.log('📂 Uploads fallback enabled:', remoteOrigin);
    }

    // CSV files on the persistent volume are only available via the authorized report route.
    const blockExports = (req: Request, res: Response, next: NextFunction) => {
        let normalized: string;
        try {
            normalized = path.posix.normalize('/' + decodeURIComponent(req.path).replace(/\\/g, '/'));
        } catch {
            res.status(400).end();
            return;
        }
        if (/^\/exports(?:\/|$)/i.test(normalized)) {
            res.status(404).end();
            return;
        }
        next();
    };

    // AVIF pictures (migration packages carry them) are labelled image/avif on this PC; Cloud's behaviour is unchanged.
    const localStatic = express.static(uploadsPath, {
        fallthrough: true,
        setHeaders: (res, filePath) => { if (isOffline() && /\.avif$/i.test(filePath)) res.setHeader('Content-Type', 'image/avif'); },
    });

    const remoteFallback = async (req: Request, res: Response) => {
        if (!remoteOrigin) {
            res.status(404).end();
            return;
        }

        const rel = req.path.replace(/^\//, '');
        if (!rel) {
            res.status(404).end();
            return;
        }

        const remoteUrl = `${remoteOrigin}/uploads/${rel}`;
        try {
            const upstream = await fetch(remoteUrl);
            if (!upstream.ok) {
                res.status(upstream.status).end();
                return;
            }
            const contentType = upstream.headers.get('content-type');
            if (contentType) res.setHeader('Content-Type', contentType);
            const cacheControl = upstream.headers.get('cache-control');
            if (cacheControl) res.setHeader('Cache-Control', cacheControl);
            const buf = Buffer.from(await upstream.arrayBuffer());
            res.send(buf);
        } catch {
            res.status(502).json({ error: 'Failed to fetch upload from remote origin' });
        }
    };

    return [blockExports, localStatic, remoteFallback];
}
