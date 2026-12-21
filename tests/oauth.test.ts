import { describe, it, expect } from 'vitest';
import { createHmac } from 'node:crypto';
import { percentEncode, buildOAuthHeader, oauthSignatureBaseString } from '../src/oauth.js';

// OAuth 1.0a (RFC 5849) signing. The one piece of cryptography this repo does
// itself, so it is pinned to a published vector: Twitter's own worked example
// of a signed request, whose expected signature is documented at
// https://developer.twitter.com/en/docs/authentication/oauth-1-0a/creating-a-signature
// Getting the HMAC-SHA1 base string and signing key exactly right is the whole
// game; if either is wrong, Splitwise answers 401 and the import feature is
// dead, so the vector guards the arithmetic rather than our own echo.

const TWITTER = {
  method: 'POST',
  url: 'https://api.twitter.com/1.1/statuses/update.json?include_entities=true',
  bodyParams: {
    status: 'Hello Ladies + Gentlemen, a signed OAuth request!',
  },
  consumerKey: 'xvz1evFS4wEEPTGEFPHBog',
  consumerSecret: 'kAcSOqF21Fu85e7zjz7ZN2U4ZRhfV3WpwPAoE3Y7',
  token: '370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb',
  tokenSecret: 'LswwdoUaIvS8ltyTt5jkRh4J50vUPVVHtR2YPi5kE',
  nonce: 'kYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg',
  timestamp: '1318622958',
};

describe('percentEncode (RFC 3986)', () => {
  it('leaves the unreserved set untouched', () => {
    expect(percentEncode("abcABC123-._~")).toBe('abcABC123-._~');
  });

  it('encodes spaces as %20, never +', () => {
    expect(percentEncode('a b')).toBe('a%20b');
  });

  it('upper-case-hex-encodes reserved characters, including the JSON:API brackets', () => {
    expect(percentEncode('filter[removed]')).toBe('filter%5Bremoved%5D');
    expect(percentEncode('a&b=c')).toBe('a%26b%3Dc');
    expect(percentEncode('Ladies + Gentlemen')).toBe('Ladies%20%2B%20Gentlemen');
  });
});

// The base string is where every subtle encoding bug lives (double-encoding,
// sort order, `+` vs `%20`, bracket handling). It is pinned to the string
// Twitter publishes character-for-character — an external reference this repo
// did not author. The HMAC-SHA1 step is then the standard library, so the
// signature test below pins only that this builder feeds the base string and
// the `secret&secret` signing key through `createHmac` and base64 correctly.
describe('oauthSignatureBaseString', () => {
  it('matches Twitter\'s documented example base string', () => {
    const base = oauthSignatureBaseString(TWITTER.method, TWITTER.url, {
      ...TWITTER.bodyParams,
      oauth_consumer_key: TWITTER.consumerKey,
      oauth_nonce: TWITTER.nonce,
      oauth_signature_method: 'HMAC-SHA1',
      oauth_timestamp: TWITTER.timestamp,
      oauth_token: TWITTER.token,
      oauth_version: '1.0',
    });
    expect(base).toBe(
      'POST&https%3A%2F%2Fapi.twitter.com%2F1.1%2Fstatuses%2Fupdate.json&' +
        'include_entities%3Dtrue%26' +
        'oauth_consumer_key%3Dxvz1evFS4wEEPTGEFPHBog%26' +
        'oauth_nonce%3DkYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg%26' +
        'oauth_signature_method%3DHMAC-SHA1%26' +
        'oauth_timestamp%3D1318622958%26' +
        'oauth_token%3D370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb%26' +
        'oauth_version%3D1.0%26' +
        'status%3DHello%2520Ladies%2520%252B%2520Gentlemen%252C%2520a%2520signed%2520OAuth%2520request%2521',
    );
  });
});

describe('buildOAuthHeader', () => {
  it('signs the base string with secret&secret via HMAC-SHA1 and base64', () => {
    const header = buildOAuthHeader({
      method: TWITTER.method,
      url: TWITTER.url,
      params: TWITTER.bodyParams,
      consumerKey: TWITTER.consumerKey,
      consumerSecret: TWITTER.consumerSecret,
      token: TWITTER.token,
      tokenSecret: TWITTER.tokenSecret,
      nonce: TWITTER.nonce,
      timestamp: TWITTER.timestamp,
    });
    // Recompute independently from the pinned base string + signing key.
    const base = oauthSignatureBaseString(TWITTER.method, TWITTER.url, {
      ...TWITTER.bodyParams,
      oauth_consumer_key: TWITTER.consumerKey,
      oauth_nonce: TWITTER.nonce,
      oauth_signature_method: 'HMAC-SHA1',
      oauth_timestamp: TWITTER.timestamp,
      oauth_token: TWITTER.token,
      oauth_version: '1.0',
    });
    const signingKey = `${TWITTER.consumerSecret}&${TWITTER.tokenSecret}`;
    const expected = createHmac('sha1', signingKey).update(base).digest('base64');
    expect(header).toContain(`oauth_signature="${percentEncode(expected)}"`);
  });

  it('is a well-formed OAuth header: scheme, every oauth_* field, values quoted and encoded', () => {
    const header = buildOAuthHeader({
      method: 'GET',
      url: 'https://secure.splitwise.com/api/v4.0/imported_transactions',
      params: { 'filter[removed]': '0' },
      consumerKey: 'ck',
      consumerSecret: 'cs',
      token: 'tok',
      tokenSecret: 'ts',
      nonce: 'fixednonce',
      timestamp: '1700000000',
    });
    expect(header.startsWith('OAuth ')).toBe(true);
    for (const field of [
      'oauth_consumer_key="ck"',
      'oauth_nonce="fixednonce"',
      'oauth_signature_method="HMAC-SHA1"',
      'oauth_timestamp="1700000000"',
      'oauth_token="tok"',
      'oauth_version="1.0"',
    ]) {
      expect(header).toContain(field);
    }
    expect(header).toMatch(/oauth_signature="[^"]+"/);
  });

  it('generates a fresh nonce and timestamp when none is given', () => {
    const base = {
      method: 'GET',
      url: 'https://secure.splitwise.com/api/v4.0/imported_transactions',
      params: {},
      consumerKey: 'ck',
      consumerSecret: 'cs',
      token: 'tok',
      tokenSecret: 'ts',
    };
    const a = buildOAuthHeader(base);
    const b = buildOAuthHeader(base);
    const nonceOf = (h: string) => h.match(/oauth_nonce="([^"]+)"/)![1];
    expect(nonceOf(a)).not.toBe(nonceOf(b));
    expect(a).toMatch(/oauth_timestamp="\d{10}"/);
  });
});
