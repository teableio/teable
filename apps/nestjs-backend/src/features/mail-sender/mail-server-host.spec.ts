import type * as NodeDns from 'node:dns';
import { promises as dns } from 'node:dns';
import { HttpErrorCode } from '@teable/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pinCallerMailServer } from './mail-server-host';

// Only the lookup the helper makes is replaced; the SSRF agents keep the real module.
vi.mock('node:dns', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeDns>();
  const promises = { ...actual.promises, lookup: vi.fn() };
  return { ...actual, default: { ...actual, promises }, promises };
});

const lookup = vi.mocked(dns.lookup) as unknown as ReturnType<typeof vi.fn>;
const resolvesTo = (...addresses: string[]) =>
  lookup.mockResolvedValue(
    addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))
  );

const ENV_KEYS = [
  'NEXT_BUILD_ENV_EDITION',
  'TEABLE_SSRF_PROTECTION_DISABLED',
  'TEABLE_SSRF_TRUSTED_ORIGINS',
] as const;

const blocked = (host: string) =>
  expect.objectContaining({
    code: HttpErrorCode.VALIDATION_ERROR,
    data: {
      localization: { i18nKey: 'httpErrors.email.mailServerHostBlocked', context: { host } },
    },
  });

describe('pinCallerMailServer', () => {
  const saved: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    lookup.mockReset();
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  describe('on cloud', () => {
    beforeEach(() => {
      process.env.NEXT_BUILD_ENV_EDITION = 'CLOUD';
    });

    it.each(['127.0.0.1', '10.0.0.5', '192.168.1.10', '169.254.169.254', '[::1]'])(
      'refuses the address %s without a lookup',
      async (host) => {
        await expect(pinCallerMailServer(host, 25)).rejects.toEqual(blocked(host));
        expect(lookup).not.toHaveBeenCalled();
      }
    );

    it('connects to a public address as given', async () => {
      await expect(pinCallerMailServer('8.8.8.8', 465)).resolves.toEqual({ host: '8.8.8.8' });
      expect(lookup).not.toHaveBeenCalled();
    });

    it('refuses a name that resolves to a private address', async () => {
      resolvesTo('10.0.0.5');
      await expect(pinCallerMailServer('smtp.attacker.test', 25)).rejects.toEqual(
        blocked('smtp.attacker.test')
      );
    });

    it('refuses a name when any of its addresses is private', async () => {
      resolvesTo('8.8.8.8', '127.0.0.1');
      await expect(pinCallerMailServer('smtp.attacker.test', 25)).rejects.toEqual(
        blocked('smtp.attacker.test')
      );
    });

    it('pins a public name to the address it was checked at, keeping the name for TLS', async () => {
      resolvesTo('8.8.4.4', '8.8.8.8');
      await expect(pinCallerMailServer(' smtp.example.com ', 465)).resolves.toEqual({
        host: '8.8.4.4',
        servername: 'smtp.example.com',
      });
      expect(lookup).toHaveBeenCalledWith('smtp.example.com', { all: true });
    });

    it('refuses a name that does not resolve', async () => {
      lookup.mockRejectedValue(Object.assign(new Error('not found'), { code: 'ENOTFOUND' }));
      await expect(pinCallerMailServer('nowhere.invalid', 25)).rejects.toEqual(
        blocked('nowhere.invalid')
      );
    });

    it('lets a host the operator trusts through, on the port it names', async () => {
      process.env.TEABLE_SSRF_TRUSTED_ORIGINS = 'https://teable.example, smtp://relay.internal:25';
      await expect(pinCallerMailServer('relay.internal', 25)).resolves.toEqual({
        host: 'relay.internal',
      });
      expect(lookup).not.toHaveBeenCalled();

      resolvesTo('10.0.0.25');
      await expect(pinCallerMailServer('relay.internal', 587)).rejects.toEqual(
        blocked('relay.internal')
      );
    });

    it('lets a trusted entry without a port through on any port', async () => {
      process.env.TEABLE_SSRF_TRUSTED_ORIGINS = 'imaps://[fd00::25]';
      await expect(pinCallerMailServer(' [fd00::25] ', 993)).resolves.toEqual({
        host: 'fd00::25',
      });
    });

    it.each(['https://127.0.0.1:443', 'https://127.0.0.1', 'http://127.0.0.1:80'])(
      'does not take the web origin %s for a mail server on any port',
      async (origin) => {
        process.env.TEABLE_SSRF_TRUSTED_ORIGINS = origin;
        await expect(pinCallerMailServer('127.0.0.1', 2525)).rejects.toEqual(blocked('127.0.0.1'));
      }
    );

    it.each(['', '   ', '[]', ' [ ] '])('refuses the empty host %j', async (host) => {
      await expect(pinCallerMailServer(host, 993)).rejects.toEqual(blocked(host));
      expect(lookup).not.toHaveBeenCalled();
    });

    it('refuses an empty host even when SSRF protection is off', async () => {
      process.env.TEABLE_SSRF_PROTECTION_DISABLED = 'true';
      await expect(pinCallerMailServer('', 993)).rejects.toEqual(blocked(''));
      await expect(pinCallerMailServer(undefined as unknown as string, 993)).rejects.toEqual(
        blocked('')
      );
    });

    it('checks nothing when the operator turned SSRF protection off', async () => {
      process.env.TEABLE_SSRF_PROTECTION_DISABLED = 'true';
      await expect(pinCallerMailServer('127.0.0.1', 25)).resolves.toEqual({ host: '127.0.0.1' });
      await expect(pinCallerMailServer('[::1]', 25)).resolves.toEqual({ host: '::1' });
    });

    it('pins a dual-stack name to its IPv4 address', async () => {
      resolvesTo('2001:4860:4860::8888', '8.8.8.8');
      await expect(pinCallerMailServer('smtp.example.com', 465)).resolves.toEqual({
        host: '8.8.8.8',
        servername: 'smtp.example.com',
      });
      resolvesTo('2001:4860:4860::8888');
      await expect(pinCallerMailServer('smtp.example.com', 465)).resolves.toEqual({
        host: '2001:4860:4860::8888',
        servername: 'smtp.example.com',
      });
    });
  });

  describe('self-hosted', () => {
    it('pins localhost to 127.0.0.1 when it lists ::1 first', async () => {
      resolvesTo('::1', '127.0.0.1');
      await expect(pinCallerMailServer('localhost', 2525)).resolves.toEqual({
        host: '127.0.0.1',
        servername: 'localhost',
      });
    });

    it('lets the private network through and pins the name', async () => {
      await expect(pinCallerMailServer('10.0.0.5', 25)).resolves.toEqual({ host: '10.0.0.5' });
      resolvesTo('192.168.1.10');
      await expect(pinCallerMailServer('mail.corp.internal', 25)).resolves.toEqual({
        host: '192.168.1.10',
        servername: 'mail.corp.internal',
      });
    });

    it.each(['169.254.169.254', '100.100.100.200', 'fd00:ec2::254'])(
      'refuses the cloud-metadata address %s',
      async (host) => {
        await expect(pinCallerMailServer(host, 80)).rejects.toEqual(blocked(host));
      }
    );

    it('refuses a name that resolves to a cloud-metadata address', async () => {
      resolvesTo('169.254.169.254');
      await expect(pinCallerMailServer('metadata.attacker.test', 80)).rejects.toEqual(
        blocked('metadata.attacker.test')
      );
    });
  });
});
