import { describe, expect, it } from 'vitest';
import { approximateIp, clientIp, normalizeIp } from './ip.js';

describe('normalizeIp', () => {
  it.each([
    ['127.0.0.1', '127.0.0.1'],
    ['::ffff:192.0.2.10', '192.0.2.10'],
    ['2001:db8::1', '2001:db8::1'],
    ['not-an-ip', null],
    [undefined, null],
  ])('%s -> %s', (input, expected) => {
    expect(normalizeIp(input)).toBe(expected);
  });
});

describe('approximateIp', () => {
  it.each([
    ['203.0.113.57', '203.0.113.x'],
    ['::ffff:198.51.100.7', '198.51.100.x'],
    ['2001:db8:1:2:3:4:5:6', '2001:db8:1::/48'],
    ['2001:0db8:0001::abcd', '2001:db8:1::/48'],
    ['::1', '0:0:0::/48'],
    [null, null],
    ['garbage', null],
  ])('%s -> %s', (input, expected) => {
    expect(approximateIp(input)).toBe(expected);
  });
});

describe('clientIp', () => {
  it('uses req.ip when it is a valid address', () => {
    expect(clientIp({ ip: '203.0.113.9', socket: { remoteAddress: '10.0.0.2' } })).toBe(
      '203.0.113.9',
    );
    expect(clientIp({ ip: '::ffff:203.0.113.9' })).toBe('203.0.113.9');
  });

  it('falls back to the socket peer for malformed or missing values', () => {
    for (const ip of ['not-an-ip', '203.0.113.5:443', '999.1.1.1', '', undefined]) {
      expect(clientIp({ ip, socket: { remoteAddress: '10.0.0.2' } })).toBe('10.0.0.2');
    }
    expect(clientIp({ ip: 'garbage' })).toBe('unknown');
  });
});
