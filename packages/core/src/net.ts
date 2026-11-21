import https from 'node:https';

/**
 * Some networks resolve api.telegram.org to IPv6 first without an IPv6 route; Node's fetch
 * then times out instead of falling back. Force IPv4 for Telegram traffic.
 */
export const ipv4Agent = new https.Agent({ keepAlive: true, family: 4 });

/** GET a JSON URL over IPv4 (used for Telegram API checks from the CLI). */
export function getJsonIpv4<T = any>(url: string, timeoutMs = 15000): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { agent: new https.Agent({ family: 4 }), timeout: timeoutMs }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        try { resolve(JSON.parse(data)); } catch { reject(new Error(`bad response (HTTP ${res.statusCode})`)); }
      });
    });
    req.on('timeout', () => req.destroy(new Error(`timeout after ${timeoutMs}ms`)));
    req.on('error', (e: any) => reject(new Error(e.code ?? e.message)));
  });
}
