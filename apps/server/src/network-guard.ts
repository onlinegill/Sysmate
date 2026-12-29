import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";

const blocked = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) {
  blocked.addSubnet(address, prefix, "ipv4");
}
for (const [address, prefix] of [
  ["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8],
  // Forms that wrap an IPv4 address and can route to one: IPv4-compatible (::a.b.c.d),
  // NAT64 (64:ff9b::/96 and the local-use 64:ff9b:1::/48), 6to4 and Teredo. Without these,
  // [::7f00:1] or [64:ff9b::7f00:1] reach 127.0.0.1 past the IPv4 list above.
  ["::", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["2002::", 16], ["2001::", 32], ["100::", 64],
] as const) {
  blocked.addSubnet(address, prefix, "ipv6");
}

export function isPrivateAddress(address: string): boolean {
  if (isIP(address) === 6) {
    // An IPv4 address inside an IPv6 one (::ffff:0:0/96), in dotted or hex form. URL parsing
    // rewrites ::ffff:127.0.0.1 to ::ffff:7f00:1, so both have to reach the IPv4 list.
    const plain = new URL(`http://[${address.split("%", 1)[0]}]/`).hostname.slice(1, -1);
    const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(plain);
    if (hex) {
      const [high, low] = [parseInt(hex[1] as string, 16), parseInt(hex[2] as string, 16)];
      return blocked.check([high >> 8, high & 255, low >> 8, low & 255].join("."), "ipv4");
    }
  }
  return blocked.check(address, isIP(address) === 6 ? "ipv6" : "ipv4");
}

/** Finds a safe IP for a host, or nothing. Connecting to this IP avoids DNS rebinding. */
export type HostResolver = (host: string) => Promise<string | undefined>;

export const resolvePublicHost: HostResolver = async (value) => {
  const host = value.replace(/^\[|\]$/g, "");
  if (isIP(host)) return isPrivateAddress(host) ? undefined : host;
  if (host === "localhost" || /\.(localhost|local|internal|ts\.net)$/i.test(host)) return undefined;
  try {
    const addresses = await lookup(host, { all: true });
    if (!addresses.length || addresses.some(({ address }) => isPrivateAddress(address))) return undefined;
    return addresses[0]?.address;
  } catch {
    return undefined;
  }
};

/** True only for web addresses whose host passes the resolver. */
export async function isWebUrlAllowed(value: string, resolve: HostResolver): Promise<boolean> {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    return (await resolve(url.hostname)) !== undefined;
  } catch {
    return false;
  }
}

export type PublicResponse = { status: number; location: string | null; body: string };

/**
 * One GET to a public address, with no redirect following. The host is checked and the
 * connection is made to that checked IP, so a DNS answer that changes between the check and
 * the connect (rebinding) cannot point the request at this machine or its networks.
 */
export async function fetchPublic(
  value: string,
  options: { timeoutMs: number; maxBytes: number; resolve?: HostResolver },
): Promise<PublicResponse> {
  const resolveHost = options.resolve ?? resolvePublicHost;
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new BlockedAddressError();
  const address = await resolveHost(url.hostname);
  if (!address) throw new BlockedAddressError();
  const family = isIP(address);
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  return await new Promise<PublicResponse>((resolve, reject) => {
    const request = send(
      url,
      {
        method: "GET",
        headers: { "user-agent": "Sysmate/1.0", accept: "text/html,text/plain,*/*;q=0.8", "accept-encoding": "identity" },
        // Pinned: whatever name the URL carries, the socket goes to the address checked above.
        // TLS still verifies the certificate against the URL's own hostname.
        lookup: (_host, lookupOptions, callback) => {
          if ((lookupOptions as { all?: boolean }).all) {
            (callback as unknown as (error: null, list: { address: string; family: number }[]) => void)(null, [{ address, family }]);
          } else {
            callback(null, address, family);
          }
        },
        timeout: options.timeoutMs,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          if (size >= options.maxBytes) return;
          chunks.push(chunk);
          size += chunk.length;
          if (size >= options.maxBytes) response.destroy();
        });
        const finish = () =>
          resolve({
            status: response.statusCode ?? 0,
            location: typeof response.headers.location === "string" ? response.headers.location : null,
            body: Buffer.concat(chunks).subarray(0, options.maxBytes).toString("utf8"),
          });
        response.on("end", finish);
        response.on("close", finish);
        response.on("error", reject);
      },
    );
    request.on("timeout", () => request.destroy(new Error("timed out")));
    request.on("error", reject);
    request.end();
  });
}

/**
 * A public page as plain text. Node would follow redirects to any host, so each hop is
 * checked here instead: a public site must not be able to hand the fetch on to this machine.
 * Answers in words rather than throwing for anything but a blocked address.
 */
export async function fetchPublicText(
  address: string,
  options: { timeoutMs: number; maxBytes: number; maxRedirects: number; resolve?: HostResolver },
): Promise<{ ok: true; text: string } | { ok: false; message: string }> {
  let target = address;
  let response: PublicResponse | undefined;
  try {
    for (let hop = 0; hop <= options.maxRedirects; hop += 1) {
      // Checks the host and connects to that checked IP, so DNS rebinding cannot swap it.
      response = await fetchPublic(target, options);
      const location = response.status >= 300 && response.status < 400 ? response.location : null;
      if (!location) break;
      if (hop === options.maxRedirects) return { ok: false, message: "That page redirected too many times." };
      target = new URL(location, target).toString();
    }
  } catch (failure) {
    if (failure instanceof BlockedAddressError) throw failure;
    return { ok: false, message: "Could not fetch that page." };
  }
  if (!response) return { ok: false, message: "Could not fetch that page." };
  if (response.status < 200 || response.status >= 300) return { ok: false, message: `The site answered with HTTP ${response.status}.` };
  const text = response.body
    .replace(/<(script|style|noscript)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return { ok: true, text };
}

export class BlockedAddressError extends Error {
  constructor() {
    super("Only public web addresses are allowed.");
  }
}
