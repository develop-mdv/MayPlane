// One authenticated stream per workspace. Only invalidations travel here.
// Clients always fetch data through the normal owner-authorized routes.
export function panelEvents(events, auth) {
  const clients = new Set();
  let timer, heartbeat;
  function end(client) {
    clients.delete(client);
    client.res.end();
    if (!clients.size) {
      clearInterval(heartbeat);
      heartbeat = undefined;
    }
  }
  function send(client, text) {
    const { res, owner } = client;
    if (
      res.destroyed ||
      (owner && !auth.active(owner)) ||
      res.writableNeedDrain
    )
      return end(client);
    res.write(text);
  }
  const dirty = new Set();
  function change(topic, id) {
    if (!clients.size) return;
    dirty.add(id ? topic + ':' + id : topic);
    timer ??= setTimeout(() => {
      timer = undefined;
      const frame = 'data: ' + JSON.stringify([...dirty]) + '\n\n';
      dirty.clear();
      for (const client of clients) send(client, frame);
    }, 90);
  }
  events.on('change', change);
  function revoke(id) {
    for (const client of clients) if (!id || id === client.owner) end(client);
  }
  events.once('shutdown', () => {
    events.off('change', change);
    clearTimeout(timer);
    revoke();
  });
  return {
    revoke,
    open(res, owner) {
      if (clients.size >= 64) {
        res.writeHead(429, { 'Retry-After': '30' });
        return res.end('{}');
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store, no-transform',
        'X-Accel-Buffering': 'no',
      });
      const client = { res, owner };
      clients.add(client);
      res.once('close', () => {
        if (clients.has(client)) end(client);
      });
      send(client, 'retry: 3000\n: connected\n\n');
      heartbeat ??= setInterval(() => {
        for (const item of clients) send(item, 'event: ping\ndata: {}\n\n');
      }, 20000).unref();
    },
  };
}
