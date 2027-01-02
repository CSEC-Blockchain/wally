import { type LookupAddress, lookup as systemLookup } from "node:dns";
import { BlockList, isIP } from "node:net";

/*
 * Webhook addresses are chosen by users, and Wally's server connects to them. Without this check, one could point at the
 * server itself or at its host's internal network.
 */

const special = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) special.addSubnet(net, bits, "ipv4");
// Only 2000::/3 is the public internet. These parts of it are not, or lead to an IPv4 address that would go unchecked.
for (const [net, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) special.addSubnet(net, bits, "ipv6");
const internet = new BlockList();
internet.addSubnet("2000::", 3, "ipv6");

export function isPublicAddress(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) return !special.check(ip, "ipv4");
  return version === 6 && internet.check(ip, "ipv6") && !special.check(ip, "ipv6");
}

export class AddressNotAllowed extends Error { constructor() { super("address_not_allowed"); } }

/** Every address of a name must be allowed, because the connection may use any of them. */
export const resolve = (host: string, allow = isPublicAddress) => new Promise<LookupAddress[]>((done, fail) => {
  const literal = host.replace(/^\[|\]$/g, "");
  const check = (found: LookupAddress[]) => (found.length && found.every((a) => allow(a.address)) ? done(found) : fail(new AddressNotAllowed()));
  if (isIP(literal)) return check([{ address: literal, family: isIP(literal) }]);
  systemLookup(host, { all: true }, (error, found) => (error ? fail(error) : check(found)));
});
