# Subscriber Certificate

A subscriber certificate names the organisation a deployment's evidence belongs to. Aulite issues it to subscribers of the signed content feed and signs it with the same publisher keys that sign content packs.

**It unlocks nothing.** Every feature of the engine works the same without one. The difference is in what the evidence says about itself:

| | Without a certificate | With a certificate |
|---|---|---|
| Audit entries | no subscriber record | each entry records the certificate it was written under, as part of the entry hash |
| Art. 12 audit report | "No subscriber certificate" | the organisation, the certificate, and a signature anyone can check |

## Installing a certificate

Aulite sends the certificate as one JSON file. Point the proxy at it:

```yaml
# aulite.config.yml
subscriber:
  certificate: ./aulite-certificate.json
```

or

```bash
AULITE_CERTIFICATE=/config/aulite-certificate.json
```

Check it:

```bash
aulite certificate show ./aulite-certificate.json
```

```
  Subscriber:   Example GmbH (HRB 000000)
  Certificate:  AUL-2027-0001, plan team
  Valid:        2027-01-10 to 2028-01-09
  SHA-256:      193bdae0…
  Status:       VERIFIED — signed by Aulite, within its validity period
```

The file is not a secret. It carries no key and gives no access to anything; it is a signed statement of a name and a period.

## Status

| Status | Meaning | What is recorded |
|---|---|---|
| `verified` | Signed by Aulite and within its validity period | The certificate, on every entry |
| `expired` | Signed by Aulite; the validity period is over | The certificate, marked as expired, on every entry |
| `untrusted` | Not signed by a key built into this version of Aulite | Nothing: the name in it is a claim, not an attestation |
| `invalid` | The file cannot be read as a certificate | Nothing |
| `none` | No certificate is configured | Nothing |

The proxy starts and works in every one of these states. A certificate that is not accepted is reported at startup and by `aulite certificate show`.

`GET /health` returns the status as `subscriberCertificate`. It does not return the organisation's name: the endpoint needs no API key.

A certificate is read when the proxy starts and judged again at every audit entry, so one that expires while the proxy runs is recorded as expired from that day. Entries written before the expiry keep saying that they were written under a valid certificate.

## What a report states, and how to check it

Section "Evidence Holder" of the Art. 12 audit report lists, for the period of the report:

- which certificate the entries were recorded under, and how many entries;
- whether the certificate stored with the audit log is signed by Aulite, checked again when the report is generated;
- the certificate itself and its signature, in base64.

The record on each entry is covered by the entry hash, so it cannot be changed afterwards without breaking the chain. The name is never taken from that record alone: if the certificate stored with the log is missing, is not signed by Aulite, or is a different certificate from the one the entries name, the report says "not verified".

To check a report without access to the deployment:

1. Decode the two base64 blocks. Line breaks and spaces in them carry no meaning.
2. The certificate is the UTF-8 text of a JSON object. Its SHA-256 is the "Certificate SHA-256" printed above it.
3. The signature is ECDSA P-384 with SHA-384, 96 bytes (`r || s`), over the bytes of `aulite-subscriber-certificate-v1`, a line feed, and the certificate text.
4. Verify it with an Aulite publisher key (`src/rules/trusted-keys.ts`).

## Certificate fields

```json
{
  "type": "aulite-subscriber-certificate",
  "format": 1,
  "serial": "AUL-2027-0001",
  "subscriber": "Example GmbH",
  "subscriberId": "HRB 000000",
  "plan": "team",
  "issuedAt": "2027-01-10",
  "validUntil": "2028-01-09"
}
```

`validUntil` is the last valid day. `subscriberId` is a company registration or VAT number and may be `null`.

The certificate file holds this object as text, and the signature over that exact text:

```json
{
  "certificate": "{\"type\":\"aulite-subscriber-certificate\", … }",
  "signature": "mSkOOpOK…"
}
```

## Issuing (publisher only)

```bash
aulite certificate issue \
  --subscriber "Example GmbH" --id "HRB 000000" \
  --serial AUL-2027-0001 --plan team --valid-until 2028-01-09 \
  --out ./aulite-certificate.json --key ~/.aulite/content-signing-key.pem
```

The command needs a publisher private key. A certificate signed with any other key is `untrusted` to every Aulite installation.
