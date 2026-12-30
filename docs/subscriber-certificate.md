# Subscriber Certificate

A subscriber certificate ties an organisation to the signing key of one deployment. Aulite issues it to subscribers of the signed content feed and signs it with the same publisher keys that sign content packs.

**It unlocks nothing.** Every feature of the engine works the same without one. The difference is in what the evidence says about itself:

| | Without a certificate | With a certificate |
|---|---|---|
| Audit entries | no subscriber record | each entry records the certificate it was written under, as part of the entry hash |
| Art. 12 audit report | "No subscriber certificate" | the organisation, and a statement signed by its deployment that anyone can check |

## How the attestation works

Three things make a chain:

1. **The deployment key.** Each deployment has its own signing key (the one also used for transparency-log anchoring). The private half never leaves the deployment.
2. **The certificate.** Aulite signs a statement: this organisation, this period, this deployment key.
3. **The report statement.** When a report is generated, the deployment signs what it states about it: the period, the number of entries and the head of the audit chain.

Someone reading a report checks Aulite's signature on the certificate, takes the deployment key from it, and checks the deployment's signature on the statement. A certificate copied to another deployment is useless there: that deployment does not hold the key the certificate names, the engine does not accept it, and nothing it produces can carry that signature.

The certificate file is not a secret. The deployment key file is.

## Getting a certificate

On the deployment:

```bash
aulite certificate request
```

This prints the public half of the deployment key (creating the key if there is none yet). Send it to Aulite. Back up the key file: a certificate is issued for one key and cannot be moved to another.

In Docker, run it in the container. The key is created in the data volume (`/app/data`), which is also where the certificate file belongs:

```bash
docker exec aulite aulite certificate request

# when the certificate arrives: put it into the volume and start the container with its path
docker cp aulite-certificate.json aulite:/app/data/
docker stop aulite && docker rm aulite
docker run -d --name aulite ... -v aulite-data:/app/data \
  -e AULITE_CERTIFICATE=/app/data/aulite-certificate.json el1ght/aulite
docker exec aulite aulite certificate show
```

Aulite sends back one JSON file. Point the proxy at it:

```yaml
# aulite.config.yml
subscriber:
  certificate: ./aulite-certificate.json
anchor:
  keyPath: ./aulite-signing-key.pem   # the deployment key; this is the default path
```

or `AULITE_CERTIFICATE=/config/aulite-certificate.json` (and `AULITE_SIGNING_KEY_PATH` for the key).

Check it:

```bash
aulite certificate show
```

```
  Certificate file: /config/aulite-certificate.json
  Deployment key:   /config/aulite-signing-key.pem (sha256:65c2f84c…)
  Subscriber:   Example GmbH (HRB 000000)
  Certificate:  AUL-2027-0001, plan team
  Valid:        2027-01-10 to 2028-01-09
  Issued for:   deployment key sha256:65c2f84c…
  SHA-256:      1d0e7a4b…
  Status:       VERIFIED — signed by Aulite, issued for this deployment's key, within its validity period
```

The command exits with status 1 when a certificate is configured and not accepted.

## Status

| Status | Meaning | Recorded on audit entries |
|---|---|---|
| `verified` | Signed by Aulite, issued for this deployment's key, within its validity period | Yes |
| `expired` | As above, but the validity period is over | Yes, marked as expired |
| `not-yet-valid` | As above, but the validity period has not started | No |
| `unbound` | Signed by Aulite, but for another deployment key, or this deployment has no key | No |
| `untrusted` | Not signed by a key built into this version of Aulite | No |
| `invalid` | The file cannot be read as a certificate | No |
| `none` | No certificate is configured | No |

The proxy starts and works in every one of these states. A certificate that is not accepted is reported at startup and by `aulite certificate show`.

`GET /health` returns the status as `subscriberCertificate`. It does not return the organisation's name: the endpoint needs no API key.

A certificate is read when the proxy starts and judged again at every audit entry, at that entry's own timestamp. One that expires while the proxy runs is recorded as expired from that moment; entries written before keep saying that they were written under a valid certificate.

## What the report checks

Section "Evidence Holder" of the Art. 12 audit report names an organisation only if all of this holds when the report is generated:

- the audit chain verifies (every entry hash is recomputed; the result is printed in section 7);
- the chain matches every anchor and every signed checkpoint made of it (section 8), if the deployment anchors its chain to a transparency log;
- the certificate stored with the audit log is the one the entries name, and Aulite signed it;
- the certificate was issued for the key of the deployment generating the report;
- what each entry records about the certificate agrees with the entry's date: "valid" inside the validity period, "expired" only after its end.

Otherwise the name is printed as "not verified", with the reason. Entries written before 0.6 cannot carry a subscriber record at all.

## Checking a report without access to the deployment

The appendix of the report prints four base64 blocks. Line breaks and spaces in them carry no meaning.

1. **Certificate.** Decode it: the UTF-8 text of a JSON object. Its SHA-256 is the "Certificate SHA-256" of section 10.
2. **Aulite's signature on the certificate.** ECDSA P-384 with SHA-384, 96 bytes (`r || s`), over the bytes of `aulite-subscriber-certificate-v1`, a line feed, and the certificate text. Verify it with an Aulite publisher key (`src/rules/trusted-keys.ts`).
3. **Statement of the deployment.** Decode it: a JSON object with the report type, the period, the time of generation, the audit chain (`valid`, number of entries, sequence and hash of the last entry), the anchors (see below), the number of entries in the period, the figures of sections 1 and 2 of the report, and for each certificate its SHA-256 with the number of entries recorded while it was valid and after it had expired.
4. **Deployment signature on the statement.** ECDSA in DER form over the bytes of `aulite-report-statement-v1`, a line feed, and the statement text, with SHA-256 for a P-256 key and SHA-384 for a P-384 key. Verify it with the `deploymentKey` of the certificate (a public key in SPKI DER, base64).

If both signatures verify and the statement lists the certificate, the report was generated by the deployment Aulite certified for that organisation, from an audit chain with that head. Anyone holding the audit log can recompute the head.

What this does not prove:

- **That the PDF was not edited afterwards.** The signature covers the statement, not the document. The statement repeats the figures of sections 1 and 2 (requests, flagged, blocked, answers withheld, risk scores, risk distribution): compare them with the printed ones. Everything else in the report can be recomputed from the audit log the statement points at.
- **That the audit log is a true record.** The deployment key belongs to the organisation: it signs what its own deployment recorded. The statement shows which organisation stands behind a report. That the chain was not rewritten afterwards is what anchoring to a public transparency log is for (section 8 of the report). The statement says how far that goes, in `anchors`. Only an anchor made with the deployment key, matching the chain, whose inclusion in the transparency log was proven when the report was generated is counted:

  | Field | Meaning |
  |---|---|
  | `status` | `covered`: a counted anchor covers the last entry of the report's period. `partial`: counted anchors exist, and entries of the period were written after the latest one; those entries are not yet fixed by the log. `none`: there is no counted anchor, and whoever can write to the audit database can rewrite the chain without a trace. |
  | `anchoredThrough` | Sequence number of the last entry a counted anchor covers. |
  | `periodThrough` | Sequence number of the last entry in the report's period. |
  | `proven` | Counted anchors. |
  | `unproven` | Anchors made with the deployment key and recorded as published, without a proof that could be checked. Not counted. |
  | `otherKeys` | Anchors made with any other key. They match the chain and are not counted: an anchor record vouches for itself with the key stored beside it. |

  The log is public: section 8 of the report prints the log index of the latest anchor, and anyone can look that entry up at [search.sigstore.dev](https://search.sigstore.dev).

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
  "validUntil": "2028-01-09",
  "deploymentKey": "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE…"
}
```

`issuedAt` and `validUntil` are the first and last valid day. `subscriberId` is a company registration or VAT number and may be `null`.

The certificate file holds this object as text, and the signature over that exact text:

```json
{
  "certificate": "{\"type\":\"aulite-subscriber-certificate\", … }",
  "signature": "e2k4gm5R…"
}
```

## Issuing (publisher only)

```bash
aulite certificate issue \
  --subscriber "Example GmbH" --id "HRB 000000" \
  --serial AUL-2027-0001 --plan team --valid-until 2028-01-09 \
  --deployment-key "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE…" \
  --out ./aulite-certificate.json --key ~/.aulite/content-signing-key.pem
```

`--deployment-key` is what the subscriber's `aulite certificate request` printed. The command needs a publisher private key; a certificate signed with any other key is `untrusted` to every Aulite installation.
