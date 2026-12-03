/**
 * How a GremlinApi instance authenticates to api.gremlin.com.
 *
 * Two shapes, because there are two deployments. The locally-run server is a single process for a
 * single person holding a static API key. The hosted server handles many people at once, each with
 * their own OAuth access token, and must never let one of them act as another.
 */
export type GremlinCredential =
  | { readonly kind: 'apiKey'; readonly value: string }
  | { readonly kind: 'oauth'; readonly value: string }
  /**
   * A credential obtained by RFC 8693 exchange, for acting on a user's behalf.
   *
   * `value` is the *client's* token, kept only as the identity this delegation belongs to and as
   * the input to the next exchange; it is never sent anywhere as a credential. `resolve` returns a
   * currently-valid API token, exchanging again when the last is close to expiry, or always when
   * `fresh` is set.
   */
  | {
      readonly kind: 'delegated';
      readonly value: string;
      readonly resolve: (fresh?: boolean) => Promise<string>;
    };

import { createHash } from 'node:crypto';

/**
 * An opaque, stable handle on whose credential this is.
 *
 * Used to key per-user state -- most importantly the response cache, which is keyed on URL alone
 * and would otherwise serve one user's teams and services to another. It is a hash, not the token
 * itself, so it can be logged and used as a Map key without becoming a way to leak a credential.
 *
 * Deliberately not the OAuth `sub` or the Gremlin user id: we do not decode the token (it is opaque
 * to us by design -- only the API can validate it), so the credential value is the only identity
 * signal available here.
 */
export function credentialFingerprint(credential: GremlinCredential): string {
  // SHA-256, because it keys the validation cache: a colliding token would be accepted on another
  // user's cached validation, and served with that user's credential.
  return createHash('sha256')
    .update(`${credential.kind}:${credential.value}`)
    .digest('hex');
}

/**
 * The `Authorization` header value this credential presents.
 *
 * Asynchronous because a delegated credential may have to exchange for a fresh API token first.
 * Resolved per request rather than once per session, so a revoked grant stops working within the
 * exchanged token's lifetime.
 */
export async function authorizationHeader(credential: GremlinCredential, fresh = false): Promise<string> {
  switch (credential.kind) {
    case 'apiKey':
      return `Key ${credential.value}`;
    case 'oauth':
      // RFC 6750. The API distinguishes an OAuth access token from an internal session token by the
      // `gremlin_oat_` prefix on the value, not by the scheme, so this stays a plain Bearer.
      return `Bearer ${credential.value}`;
    case 'delegated':
      // Note what is absent: `credential.value`. The client's token never reaches a header.
      return `Bearer ${await credential.resolve(fresh)}`;
  }
}

/**
 * The credential for the locally-run server, from `GREMLIN_API_KEY`.
 *
 * <p>Only the stdio config carries that key; the hosted config has no field for it, which is what
 * keeps the hosted server from ever falling back to a process-wide credential.
 */
export function apiKeyCredential(value: string): GremlinCredential {
  return { kind: 'apiKey', value };
}

/** The credential for one authenticated user of the hosted server. */
export function oauthCredential(accessToken: string): GremlinCredential {
  return { kind: 'oauth', value: accessToken };
}

/** Builds a {@link GremlinCredential} of kind `delegated`; see the type for what `value` holds. */
export function delegatedCredential(
  subjectToken: string,
  resolve: (fresh?: boolean) => Promise<string>,
): GremlinCredential {
  return { kind: 'delegated', value: subjectToken, resolve };
}

/** The one credential kind that resolves to an exchanged token; see {@link exchangedOnly}. */
type Delegated = Extract<GremlinCredential, { kind: 'delegated' }>;

/**
 * Accepts only a credential that resolves to an exchanged token.
 *
 * <p>This is design invariant 13 -- the MCP server never sends a client-supplied token upstream --
 * enforced where the doc says it is enforced: the hosted server builds its API client only from
 * an exchanged token, and calls this on the way in.
 *
 * <p>It has to be the kind and not merely "not an API key": `oauth` is the kind whose `value` *is*
 * the client's own token (D31), so accepting one would forward it upstream. An `apiKey` is refused
 * by the same check, and would anyway be wrong twice over: a static key on the hosted transport,
 * under the wrong scheme.
 */
export function exchangedOnly(credential: GremlinCredential): Delegated {
  if (credential.kind !== 'delegated') {
    throw new Error(
      `A hosted credential must be delegated, not ${credential.kind}: the token sent upstream is always an exchanged one`,
    );
  }
  return credential;
}
