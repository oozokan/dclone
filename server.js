const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');

const PORT = process.env.PORT || 3000;

// In-memory room state
// rooms: Map<roomName, { clients: Map<clientId, {res, joinedAt: number}> }>
const rooms = new Map();

function sendSSE(res, event, data) {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

function serveStatic(req, res) {
  const parsed = url.parse(req.url);
  let filePath = parsed.pathname;
  if (filePath === '/') filePath = '/index.html';

  const publicDir = path.join(__dirname, 'public');
  const absPath = path.normalize(path.join(publicDir, filePath));
  if (!absPath.startsWith(publicDir)) {
    res.writeHead(403); res.end('Forbidden');
    return;
  }

  fs.readFile(absPath, (err, data) => {
    if (err) {
      res.writeHead(404); res.end('Not found');
    } else {
      let contentType = 'text/plain';
      if (absPath.endsWith('.html')) contentType = 'text/html; charset=utf-8';
      else if (absPath.endsWith('.css')) contentType = 'text/css';
      else if (absPath.endsWith('.js')) contentType = 'application/javascript';
      res.writeHead(200, { 'Content-Type': contentType });
      res.end(data);
    }
  });
}

function handleSSE(req, res, room, clientId) {
  // Init SSE headers
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'Access-Control-Allow-Origin': '*',
  });

  // Heartbeat to keep connection alive through proxies
  const ping = setInterval(() => {
    try { res.write(': ping\n\n'); } catch {}
  }, 25000);

  if (!rooms.has(room)) rooms.set(room, { clients: new Map() });
  const r = rooms.get(room);

  // Collect existing peers (exclude self)
  const peers = Array.from(r.clients.keys()).filter((id) => id !== clientId);

  // Register client
  r.clients.set(clientId, { res, joinedAt: Date.now() });

  // Welcome with peers list
  sendSSE(res, 'welcome', { id: clientId, peers });

  // Notify others
  for (const [otherId, c] of r.clients) {
    if (otherId === clientId) continue;
    sendSSE(c.res, 'peer-joined', { id: clientId });
  }

  req.on('close', () => {
    clearInterval(ping);
    // Remove client and notify others
    const rr = rooms.get(room);
    if (rr) {
      rr.clients.delete(clientId);
      for (const [otherId, c] of rr.clients) {
        sendSSE(c.res, 'peer-left', { id: clientId });
      }
      if (rr.clients.size === 0) rooms.delete(room);
    }
  });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      try {
        const json = body ? JSON.parse(body) : {};
        resolve(json);
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const parsed = url.parse(req.url, true);

  // CORS for API
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    return res.end();
  }

  if (parsed.pathname === '/sse' && req.method === 'GET') {
    const room = (parsed.query.room || '').toString();
    const id = (parsed.query.id || '').toString();
    if (!room || !id) { res.writeHead(400); return res.end('room and id required'); }
    return handleSSE(req, res, room, id);
  }

  if (parsed.pathname === '/signal' && req.method === 'POST') {
    try {
      const { room, from, to, dataType, data } = await readJsonBody(req);
      if (!room || !from || !dataType) { res.writeHead(400); return res.end('bad request'); }
      const r = rooms.get(room);
      if (!r) { res.writeHead(404); return res.end('room not found'); }

      // direct to a target or broadcast to all others
      if (to) {
        const target = r.clients.get(to);
        if (target) sendSSE(target.res, 'signal', { from, dataType, data });
      } else {
        for (const [otherId, c] of r.clients) {
          if (otherId === from) continue;
          sendSSE(c.res, 'signal', { from, dataType, data });
        }
      }
      res.writeHead(200, { 'Access-Control-Allow-Origin': '*' });
      return res.end('ok');
    } catch (e) {
      res.writeHead(500); return res.end('server error');
    }
  }

  // Static files
  return serveStatic(req, res);
});

server.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});