// Both webhook URLs are public. Anyone who finds them can post an "inbound
// SMS" or press a Slack button, so both requests are checked against the
// signature the sender computed with a secret only the two sides know.

import { createHmac, timingSafeEqual } from 'node:crypto';

function same(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

// Twilio: HMAC-SHA1 over the full URL it called, followed by every POST
// parameter as name + value, names sorted. Base64. Header X-Twilio-Signature.
//
// The URL must be the one Twilio used, byte for byte. Behind a proxy that
// rewrites the scheme or host, the signature is computed over the public URL,
// not over what the workflow sees.
export function twilioSignature(authToken, url, params) {
  const data = Object.keys(params).sort().reduce((acc, k) => acc + k + params[k], url);
  return createHmac('sha1', authToken).update(data, 'utf8').digest('base64');
}

export function verifyTwilio(authToken, url, params, signature) {
  if (!signature) return false;
  return same(twilioSignature(authToken, url, params), signature);
}

// Slack: HMAC-SHA256 over "v0:<timestamp>:<raw body>", hex, prefixed "v0=".
// A request older than five minutes is refused even with a valid signature,
// otherwise a captured button press can be replayed.
export const SLACK_MAX_AGE_S = 5 * 60;

export function slackSignature(signingSecret, timestamp, rawBody) {
  return 'v0=' + createHmac('sha256', signingSecret).update(`v0:${timestamp}:${rawBody}`, 'utf8').digest('hex');
}

export function verifySlack(signingSecret, timestamp, rawBody, signature, nowS) {
  if (!signature || !timestamp) return false;
  if (Math.abs(nowS - Number(timestamp)) > SLACK_MAX_AGE_S) return false;
  return same(slackSignature(signingSecret, timestamp, rawBody), signature);
}
