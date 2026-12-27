import type { Request, Response } from 'express';
import type { Pool, PoolClient, Notification } from 'pg';

interface Options {
  pool: () => Pool | null;
  // Static application channels only. Never interpolate request parameters into LISTEN.
  channels: readonly string[];
  authorize?: () => Promise<403 | 404 | undefined>;
  connected: Record<string, unknown>;
  receive: (message: Notification, send: (payload: unknown) => void) => void;
}

export async function notificationStream(req: Request, res: Response, options: Options) {
  let closed = false;
  let settingUp = true;
  let discarded = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let client: PoolClient | undefined;
  const subscribed: string[] = [];

  function active() {
    return !closed && !req.aborted && !res.destroyed && !res.writableEnded;
  }

  function send(payload: unknown) {
    if (!active()) return; // ownership filters may outlive both the stream and the checkout
    try { res.write(`data: ${JSON.stringify(payload)}\n\n`); }
    catch { stop(); }
  }

  function onMessage(message: Notification) {
    if (active() && subscribed.includes(message.channel)) options.receive(message, send);
  }

  async function release() {
    // Setup owns the checkout until the last in-flight command has settled.
    if (settingUp || !client) return;
    const owned = client;
    client = undefined;
    owned.off('notification', onMessage);
    try {
      for (const channel of subscribed) {
        if (discarded) break;
        await owned.query('UNLISTEN ' + channel);
      }
    } catch {
      discarded = true;
    } finally {
      owned.off('error', onError);
      owned.off('end', onError);
      owned.release(discarded);
    }
  }

  function onError() {
    discarded = true;
    stop();
  }

  function requestClosed() {
    // IncomingMessage close can also mean the GET body finished on a live socket.
    if (!req.complete || !req.socket || req.socket.destroyed || req.aborted) stop();
  }

  function stop() {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    req.off('close', requestClosed);
    req.off('aborted', stop);
    res.off('close', stop);
    res.off('error', stop);
    res.off('finish', stop);
    void release();
    if (!res.destroyed && !res.writableEnded) res.end();
  }

  req.on('close', requestClosed);
  req.on('aborted', stop);
  res.on('close', stop);
  res.on('error', stop);
  res.on('finish', stop);
  try {
    if (!active()) return;
    const denial = await options.authorize?.();
    if (!active()) return;
    if (denial) {
      res.status(denial).json({ error: denial === 404 ? 'Order not found' : 'Access denied' });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
    });
    send({ type: 'connected', ...options.connected });
    if (!active()) return;
    heartbeat = setInterval(() => send({ type: 'heartbeat', timestamp: new Date().toISOString() }), 30000);
    const pool = options.pool();
    if (!pool) return;
    client = await pool.connect();
    client.on('error', onError);
    client.on('end', onError);
    for (const channel of options.channels) {
      if (!active()) return;
      await client.query('LISTEN ' + channel);
      subscribed.push(channel);
    }
    if (active()) client.on('notification', onMessage);
  } catch {
    discarded = true;
    if (active() && !res.headersSent) res.status(500).json({ error: 'Stream failed' });
    stop();
  } finally {
    settingUp = false;
    if (!active()) {
      stop();
      await release();
    }
  }
}
