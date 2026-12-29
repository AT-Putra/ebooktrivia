# Duitku POP: what the official docs say (read 2026-12-29)

Sources: <https://docs.duitku.com/pop/en/> (changelog entry Dec 2026) and, for the status check, <https://docs.duitku.com/api/en/> "Check
Transaction". Nothing here is verified against the sandbox yet; mark each line when it is.

| Call | Facts |
|---|---|
| Create invoice | `POST` JSON to `https://api-sandbox.duitku.com/api/merchant/createInvoice` (production `https://api-prod.duitku.com/...`). Headers `x-duitku-merchantcode`, `x-duitku-timestamp` (UNIX ms), `x-duitku-signature`, `x-duitku-signature-version: 2` |
| Signature V2 (recommended) | hex `HMAC_SHA256(merchantCode + timestamp + sha256hex(minified JSON body), apiKey)`. V1 (legacy, the default without the version header): `merchantCode + timestamp`. MD5 and plain SHA-256: deprecated since April 2026 |
| Body | required: `paymentAmount` (integer, minimum 10000 IDR per the API page), `merchantOrderId` (max 50, new for every transaction), `productDetails` (255), `email`, `callbackUrl`, `returnUrl` (255). Optional: `customerVaName` (max **20**), `phoneNumber`, `itemDetails` (must add up to the amount), `customerDetail`, `expiryPeriod` (minutes), `paymentMethod` (ONE code) |
| Answer | `reference`, `paymentUrl` = `https://app-sandbox.duitku.com/redirect_checkout?reference=...`, `statusCode` `00`. HTTP 409: the same order id is still in progress; 400: the same id with another amount |
| Callback | `POST` `x-www-form-urlencoded` to our `callbackUrl`; answer HTTP 200; resent up to 5 times, then an e-mail. Signed with the version of the invoice. V2: `merchantCode + amount + merchantOrderId + reference + paymentCode + resultCode + publisherOrderId` (V1: the first three only). Use `amount` exactly as received. `resultCode` `00` paid, `01`/`02` failed |
| Callback source addresses | sandbox 182.23.85.11, .12, 103.177.101.187, .188; production 182.23.85.8-.10, .13, .14, 103.177.101.184-.186, .189, .190 |
| Redirect | `GET returnUrl?merchantOrderId&resultCode&reference`, `00` paid, `01` not paid yet, `02` cancelled or failed. "Never use resultCode to update payment status" |
| Status check | `POST` to `https://sandbox.duitku.com/webapi/api/merchant/transactionStatus` (production `https://passport.duitku.com/...`) with `merchantCode`, `merchantOrderId`, `signature` = hex `HMAC_SHA256(merchantCode + merchantOrderId, apiKey)`. Answers `merchantOrderId`, `reference`, `amount`, `fee`, `statusCode`, `statusMessage` |

Consequences for us:

- V2 everywhere: its callback signature covers the payment result. We still decide "paid" only from our own status check, as with Midtrans.
- **POP cannot limit an order to a list of methods** (`paymentMethod` takes one code or none), so methods are switched on and off in Duitku's
  dashboard, not in our console.
- The answer of the status check carries no signature, unlike Midtrans': it is trusted because we asked over HTTPS. It returns the real `fee`.
- No refund call is documented for POP: refunds are made in Duitku's dashboard. **We do not learn of them:** no status means "refunded", so the
  order stays paid here (prizes, revenue and the adnet's postback included) unless the status check turns out to change after a refund.

To find out on the sandbox, before production:

1. The status answer for an invoice nobody opened, and for an unknown order id (we expect HTTP 404).
2. The formats of `amount` and `fee`, and whether `fee` is 0 when it is not known yet.
3. The status after a refund (above).
4. Whether `02` can appear while the invoice can still be paid, and whether a fee charged to the buyer changes `amount`.
- Sandbox cards: 4000 0000 0000 0044 and 5500 0000 0000 0004, 03/33, CVV 123. Virtual accounts have a demo payment page.
