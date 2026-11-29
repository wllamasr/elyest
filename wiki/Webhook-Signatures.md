# Webhook Signatures

When your app sends webhooks, receivers need to know the call really came from you and was not replayed. `@elyest/core/webhooks` signs the body with a secret (HMAC-SHA256) and verifies it on the receiving side. The same functions work for both: you sign the calls you send, and you verify the calls you receive.

```ts
import {
  generateWebhookSecret,
  verifyWebhookSignature,
  webhookSignatureHeader,
} from '@elyest/core/webhooks';

const secret = generateWebhookSecret(); // whsec_...
const body = JSON.stringify({ type: 'invoice.paid' });
const timestamp = Math.floor(Date.now() / 1000);

const header = webhookSignatureHeader([secret], timestamp, body);
// t=1700000000,v1=3c1f...

verifyWebhookSignature(header, body, secret); // true
```

## The signature format

The header is `Webhook-Signature: t=<unix seconds>,v1=<hex>`. The `v1` value is `HMAC-SHA256(secret, "<t>.<raw body>")` in lower-case hex. The timestamp is part of the signed text, so an attacker cannot change it. Sign and verify the exact body bytes as text. Re-serialising the JSON changes the signature.

## Secrets

`generateWebhookSecret()` returns a new random secret: `whsec_` followed by 43 URL-safe characters (256 bits). Show it to the receiving party once, and store it encrypted (see [sealed secrets](Security-Helpers#sealed-secrets)).

`isWebhookSecret(value)` is a type guard that returns true for a string with that exact shape. Use it to tell a real secret from a value that failed to decrypt.

## Sending

`webhookSignatureHeader(secrets, timestamp, body)` returns the header value.

| Parameter | Type | Description |
| --- | --- | --- |
| `secrets` | `readonly string[]` | One or more live secrets, newest first. An empty list throws. |
| `timestamp` | `number` | Unix time in seconds. |
| `body` | `string` | The exact body you send. |

Send these headers with the call, using the exported names:

| Constant | Value | Meaning |
| --- | --- | --- |
| `WEBHOOK_SIGNATURE_HEADER` | `Webhook-Signature` | The signature header. |
| `WEBHOOK_TIMESTAMP_HEADER` | `Webhook-Timestamp` | The timestamp, for receivers that want it separately. |
| `WEBHOOK_EVENT_ID_HEADER` | `Webhook-Event-Id` | A stable id of the event, so receivers can deduplicate. |
| `WEBHOOK_DELIVERY_ID_HEADER` | `Webhook-Delivery-Id` | The id of this delivery attempt. |

The library only produces the signature. You set the other three headers yourself. To call a customer's URL safely, send with [Safe Fetch](Safe-Fetch):

```ts
import { safeFetch } from '@elyest/core/net';
import {
  WEBHOOK_DELIVERY_ID_HEADER,
  WEBHOOK_EVENT_ID_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
  webhookSignatureHeader,
} from '@elyest/core/webhooks';

export async function deliver(url: string, secrets: string[], eventId: string, payload: unknown) {
  const body = JSON.stringify(payload);
  const timestamp = Math.floor(Date.now() / 1000);
  return safeFetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      [WEBHOOK_SIGNATURE_HEADER]: webhookSignatureHeader(secrets, timestamp, body),
      [WEBHOOK_TIMESTAMP_HEADER]: String(timestamp),
      [WEBHOOK_EVENT_ID_HEADER]: eventId,
      [WEBHOOK_DELIVERY_ID_HEADER]: crypto.randomUUID(),
    },
    body,
  });
}
```

## Receiving

`verifyWebhookSignature(header, body, secret, options?)` returns `true` or `false`. It never throws. It returns `true` only when the header is well formed, the timestamp is within tolerance, and one `v1` value equals the expected HMAC (compared in constant time).

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `toleranceSeconds` | `number` | `300` (`WEBHOOK_SIGNATURE_TOLERANCE_SECONDS`) | How far the timestamp may be from now, in the past or the future. |
| `now` | `number` | current time | Unix seconds to compare against. For tests. |

To get the exact body text in a controller, use `@RawBody()`. It gives you the body as received, as a string, and the route is registered with Elysia's text parser. Do not mix `@RawBody()` with `@Body()` on one route: `createApp` throws a `BootError` at boot.

```ts
import { Controller, Headers, Post, Public, RawBody, UnauthorizedError } from '@elyest/core';
import { verifyWebhookSignature, WEBHOOK_SIGNATURE_HEADER } from '@elyest/core/webhooks';

@Controller('/webhooks')
export class WebhookController {
  @Post('/billing')
  @Public()
  receive(@Headers(WEBHOOK_SIGNATURE_HEADER.toLowerCase()) signature: string, @RawBody() raw: string) {
    if (!verifyWebhookSignature(signature, raw, process.env.BILLING_WEBHOOK_SECRET!)) {
      throw new UnauthorizedError('Invalid signature');
    }
    const event = JSON.parse(raw);
    // handle event.type ...
    return { received: true };
  }
}
```

The route is `@Public()` because the signature, not a session, is the credential. If your app uses cookies, a webhook caller sends no `Origin` header and passes the CSRF check; you can also exempt the path with `csrf.exemptPathPrefixes` (see [HTTP Security](HTTP-Security#csrf-origin-check)). Header names reach your handler in lower case. See [Controllers and Routes](Controllers-and-Routes) for the parameter decorators and [Access Control](Access-Control) for `@Public`.

A receiver should also reject an event id it has already processed. Signatures prove who sent the call; they do not stop a valid call from being delivered twice inside the tolerance window.

## Rotating secrets

During a rotation you sign with both the new and the old secret, newest first. The header then holds one `v1` per secret:

```ts
const header = webhookSignatureHeader([newSecret, oldSecret], timestamp, body);
// t=1700000000,v1=<signed with newSecret>,v1=<signed with oldSecret>
```

A receiver that still has the old secret verifies against the old `v1`; one that has switched verifies against the new one. When every receiver has the new secret, stop sending the old one. On the receiving side `verifyWebhookSignature` takes one secret at a time. During your own rotation, try both:

```ts
const valid = [currentSecret, previousSecret].some((secret) => verifyWebhookSignature(header, raw, secret));
```

## Errors and boot checks

| Situation | Result |
| --- | --- |
| `webhookSignatureHeader` with no secrets | Throws `A webhook is signed with at least one secret`. |
| `verifyWebhookSignature` with a missing, malformed or expired header | Returns `false`. |
| `verifyWebhookSignature` with the wrong secret or a changed body | Returns `false`. |
| `@RawBody()` together with `@Body()` on one route | `createApp` throws a `BootError` at boot. |
