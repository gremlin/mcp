import { describe, it, expect } from 'vitest';

import {
  apiKeyCredential,
  authorizationHeader,
  credentialFingerprint,
  delegatedCredential,
  exchangedOnly,
  oauthCredential,
} from '../../src/auth/credential';

describe('authorizationHeader', () => {
  it('presents an API key under the Gremlin Key scheme', async () => {
    expect(await authorizationHeader({ kind: 'apiKey', value: 'abc' })).toBe('Key abc');
  });

  it('presents an OAuth access token as an RFC 6750 bearer', async () => {
    expect(await authorizationHeader(oauthCredential('gremlin_oat_xyz'))).toBe('Bearer gremlin_oat_xyz');
  });
});

describe('credentialFingerprint', () => {
  it('is stable for the same credential', () => {
    const token = 'gremlin_oat_stable';
    expect(credentialFingerprint(oauthCredential(token))).toBe(
      credentialFingerprint(oauthCredential(token)),
    );
  });

  it('differs between users', () => {
    expect(credentialFingerprint(oauthCredential('token-a'))).not.toBe(
      credentialFingerprint(oauthCredential('token-b')),
    );
  });

  it('is a full-width cryptographic digest, not a bucketing hash', () => {
    // This value keys the validation cache, so its width is a security parameter: a colliding token
    // would be served on another user's cached validation.
    const fingerprint = credentialFingerprint(oauthCredential('gremlin_oat_abc'));

    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it('separates credentials that differ only in their last character', () => {
    // A weak polynomial hash over short, highly-similar tokens is exactly where collisions show
    // up first, so this is the shape worth pinning.
    const seen = new Set(
      Array.from({ length: 256 }, (_, i) =>
        credentialFingerprint(oauthCredential(`gremlin_oat_token_${i}`)),
      ),
    );

    expect(seen.size).toBe(256);
  });

  it('does not contain the credential it describes', () => {
    // It is used as a Map key and appears in logs, so leaking the token through it would undo the
    // reason for hashing at all.
    const token = 'gremlin_oat_super_secret_value';
    expect(credentialFingerprint(oauthCredential(token))).not.toContain(token);
  });

  it('separates an API key from an OAuth token of the same value', () => {
    expect(credentialFingerprint({ kind: 'apiKey', value: 'same' })).not.toBe(
      credentialFingerprint({ kind: 'oauth', value: 'same' }),
    );
  });
});

describe('apiKeyCredential', () => {
  it('wraps the configured key', () => {
    expect(apiKeyCredential('from-config')).toEqual({ kind: 'apiKey', value: 'from-config' });
  });
});

describe('exchangedOnly', () => {
  it('refuses a credential that is not an exchanged one', () => {
    // Design invariant 13: the hosted API client is built only from an exchanged token. An oauth
    // credential's value is the client's own token (D31), so accepting one would forward that token
    // upstream.
    expect(() => exchangedOnly(oauthCredential('gremlin_oat_client'))).toThrow(/must be delegated/);
    expect(() => exchangedOnly({ kind: 'apiKey', value: 'a-key' })).toThrow(/must be delegated/);
  });

  it('never presents the client token it delegates for', async () => {
    const credential = exchangedOnly(delegatedCredential('gremlin_oat_client', async () => 'exchanged'));

    expect(await authorizationHeader(credential)).not.toContain('gremlin_oat_client');
  });
});
