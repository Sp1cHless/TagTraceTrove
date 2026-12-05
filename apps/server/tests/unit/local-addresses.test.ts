import { expect, it } from 'vitest';
import type { NetworkInterfaceInfo } from 'node:os';
import { isPrivateIpv4, localPrivateAddresses } from '../../src/http/local-addresses.js';

const interfaces = (entries: Record<string, Array<Partial<NetworkInterfaceInfo>>>) =>
  Object.fromEntries(Object.entries(entries).map(([name, values]) => [name, values.map(value => ({
    address: '', netmask: '', mac: '00:00:00:00:00:00', internal: false, cidr: null, family: 'IPv4', ...value,
  }))])) as NodeJS.Dict<NetworkInterfaceInfo[]>;

it('lists private IPv4 addresses with physical adapters first and virtual ones last', () => {
  const listed = localPrivateAddresses(interfaces({
    'Ethernet': [{ address: '10.0.0.5' }],
    'WLAN': [{ address: '192.168.10.30' }],
    'vEthernet (WSL)': [{ address: '172.26.0.1' }],
    'Loopback Pseudo-Interface 1': [{ address: '127.0.0.1', internal: true }],
    'Public': [{ address: '8.8.8.8' }],
    'Link local': [{ address: '169.254.10.20' }],
    'IPv6 only': [{ address: 'fe80::1', family: 'IPv6' }],
  }));
  expect(listed).toEqual([
    { address: '10.0.0.5', interface: 'Ethernet', virtual: false },
    { address: '192.168.10.30', interface: 'WLAN', virtual: false },
    { address: '172.26.0.1', interface: 'vEthernet (WSL)', virtual: true },
  ]);
});

it('keeps one row per address and prefers the physical interface when two share it', () => {
  const listed = localPrivateAddresses(interfaces({
    'vEthernet (Default Switch)': [{ address: '192.168.1.20' }],
    'WLAN': [{ address: '192.168.1.20' }],
  }));
  expect(listed).toEqual([{ address: '192.168.1.20', interface: 'WLAN', virtual: false }]);
});

it('accepts only unambiguous RFC1918 IPv4 literals', () => {
  for (const value of ['10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.1']) expect(isPrivateIpv4(value)).toBe(true);
  for (const value of ['172.15.0.1', '172.32.0.1', '192.169.1.1', '8.8.8.8', '127.0.0.1', '169.254.1.1', '192.168.01.1', '192.168.1', '192.168.1.256', '']) expect(isPrivateIpv4(value)).toBe(false);
});
