// TCP proxy that delays every chunk in both directions, to test users on a
// slow link (other office, VPN). Order is kept: a chunk is never sent before
// the previous one, so jitter does not reorder the stream (as with TCP).
import net from 'node:net';

export function startDelayProxy({ listenPort, targetPort, delayMs = 150, jitterMs = 30 }) {
  const sockets = new Set();
  // One queue and one timer per direction: separate timers per chunk can fire
  // out of order (sub-millisecond deadlines), which corrupts the stream.
  const pipe = (from, to) => {
    const queue = [];
    let timer = null, ended = false, lastAt = 0;
    const drain = () => {
      timer = null;
      while (queue.length && queue[0].at <= Date.now()) {
        const { chunk } = queue.shift();
        if (!to.destroyed) to.write(chunk);
      }
      if (queue.length) timer = setTimeout(drain, queue[0].at - Date.now());
      else if (ended) to.end();
    };
    from.on('data', chunk => {
      lastAt = Math.max(lastAt, Date.now() + delayMs + Math.random() * jitterMs);
      queue.push({ at: lastAt, chunk });
      if (!timer) timer = setTimeout(drain, queue[0].at - Date.now());
    });
    from.on('end', () => { ended = true; if (!timer) drain(); });
    from.on('error', () => to.destroy());
  };
  const server = net.createServer(client => {
    const upstream = net.connect(targetPort, '127.0.0.1');
    sockets.add(client); sockets.add(upstream);
    client.on('close', () => sockets.delete(client));
    upstream.on('close', () => sockets.delete(upstream));
    pipe(client, upstream);
    pipe(upstream, client);
  });
  return new Promise(resolve => server.listen(listenPort, '127.0.0.1', () => resolve({
    close: () => new Promise(r => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
  })));
}
