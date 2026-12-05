import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os';

/** One interface address the desktop can be reached on from the phone's LAN. */
export interface LocalPrivateAddress {
  address: string;
  interface: string;
  /** Hyper-V/WSL/VM/Docker/tunnel adapters: listed so the person can recognize them, never the default. */
  virtual: boolean;
}

const VIRTUAL_INTERFACE = /(vEthernet|WSL|Hyper-?V|VMware|VirtualBox|Docker|Tailscale|ZeroTier|VPN|TAP|TUN)/i;

export function isPrivateIpv4(value: string): boolean {
  const parts = value.split('.');
  if (parts.length !== 4) return false;
  const octets = parts.map(Number);
  if (parts.some((part, index) => part === '' || String(octets[index]) !== part || octets[index]! > 255)) return false;
  return octets[0] === 10
    || (octets[0] === 172 && octets[1]! >= 16 && octets[1]! <= 31)
    || (octets[0] === 192 && octets[1] === 168);
}

/**
 * Every private IPv4 address of this machine, physical adapters first. The launcher's
 * single `T3_PAIRED_HOST` cannot describe a laptop with Wi-Fi, Ethernet and a WSL
 * adapter at once, and its ordinal sort used to hand the phone a WSL address that the
 * phone can never dial. The desktop's pairing panel lists these instead so the person
 * (or the default order) picks the address that is actually on the phone's network.
 */
export function localPrivateAddresses(interfaces: Record<string, NetworkInterfaceInfo[] | undefined> = networkInterfaces()): LocalPrivateAddress[] {
  const seen = new Map<string, LocalPrivateAddress>();
  for (const name of Object.keys(interfaces)) {
    const entries = interfaces[name];
    if (!entries) continue;
    for (const entry of entries) {
      const family = String(entry.family);
      if (family !== 'IPv4' || entry.internal || !isPrivateIpv4(entry.address)) continue;
      const candidate = { address: entry.address, interface: name, virtual: VIRTUAL_INTERFACE.test(name) };
      const existing = seen.get(entry.address);
      if (existing === undefined || (existing.virtual && !candidate.virtual)) seen.set(entry.address, candidate);
    }
  }
  return [...seen.values()].sort((left, right) =>
    Number(left.virtual) - Number(right.virtual)
    || left.interface.localeCompare(right.interface, 'en', { numeric: true, sensitivity: 'base' })
    || left.address.localeCompare(right.address));
}
