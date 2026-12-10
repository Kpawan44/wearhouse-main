/**
 * Live updates over WebSocket — the replacement for Firestore's onSnapshot.
 *
 * A terminal connects, authenticates with its session token, and tells the
 * server the last change sequence it saw. The server replays anything it
 * missed, then streams new changes as they commit. That sequence number is what
 * makes a terminal coming back from a dead Wi-Fi spot correct rather than
 * hopeful: it gets exactly the changes it missed, in order, once.
 */

import { WebSocketServer } from 'ws';

const clients = new Set();

const HEARTBEAT_MS = 30000;

export function attachRealtime(server, { resolveSession, changesSince, currentSeq }) {
  const wss = new WebSocketServer({ server, path: '/ws' });

  wss.on('connection', socket => {
    const client = { socket, user: null, alive: true, subscribed: false };
    clients.add(client);

    socket.on('pong', () => {
      client.alive = true;
    });

    socket.on('message', raw => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return send(socket, { type: 'error', error: 'Malformed message.' });
      }

      if (msg.type === 'auth') {
        const user = resolveSession(msg.token);
        if (!user) {
          send(socket, { type: 'auth_failed', error: 'Invalid or expired session.' });
          // Give the client a moment to read the reason before closing.
          setTimeout(() => socket.close(4401, 'unauthenticated'), 50);
          return;
        }
        client.user = user;
        const serverSeq = currentSeq();
        const since = Number(msg.since || 0);

        send(socket, { type: 'auth_ok', user, seq: serverSeq });

        if (since > 0 && since < serverSeq) {
          const missed = changesSince(since);
          if (missed.length > 0) {
            send(socket, { type: 'changes', changes: missed, seq: missed[missed.length - 1].seq });
          } else {
            // The gap fell outside the retained log window, so a delta cannot
            // be trusted. Tell the client to reload in full rather than leave
            // it silently missing transactions.
            send(socket, { type: 'resync_required', seq: serverSeq });
          }
        } else if (since > serverSeq) {
          // The client is ahead of the server: the database was restored from a
          // backup, or it is pointed at a different server. A full reload is
          // the only safe answer.
          send(socket, { type: 'resync_required', seq: serverSeq });
        }

        client.subscribed = true;
        return;
      }

      if (!client.user) {
        return send(socket, { type: 'error', error: 'Authenticate first.' });
      }

      if (msg.type === 'ping') {
        send(socket, { type: 'pong', seq: currentSeq() });
      }
    });

    socket.on('close', () => clients.delete(client));
    socket.on('error', () => clients.delete(client));
  });

  // Drop sockets that stopped answering, so a terminal that lost power does not
  // sit in the broadcast set forever.
  const heartbeat = setInterval(() => {
    for (const client of clients) {
      if (!client.alive) {
        client.socket.terminate();
        clients.delete(client);
        continue;
      }
      client.alive = false;
      try {
        client.socket.ping();
      } catch {
        clients.delete(client);
      }
    }
  }, HEARTBEAT_MS);
  heartbeat.unref?.();

  server.on('close', () => clearInterval(heartbeat));
  return wss;
}

export function broadcastChanges(changes) {
  if (!changes || changes.length === 0) return;
  const payload = JSON.stringify({
    type: 'changes',
    changes,
    seq: changes[changes.length - 1].seq
  });
  for (const client of clients) {
    if (!client.subscribed || !client.user) continue;
    try {
      client.socket.send(payload);
    } catch {
      clients.delete(client);
    }
  }
}

export function connectedCount() {
  return clients.size;
}

function send(socket, obj) {
  try {
    socket.send(JSON.stringify(obj));
  } catch {
    /* socket already gone */
  }
}
