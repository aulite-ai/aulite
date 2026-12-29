# Content Packs

The rules Aulite evaluates — keyword rules and LLM-judge prompts per domain — are its **content pack**. A pack is a directory of domain folders plus a manifest:

```
rules/
  manifest.json     name, version, dates, sha256 of every content file
  manifest.sig      publisher signature over manifest.json
  base/rules.yml
  hr/rules.yml
  hr/prompt.txt
  ...
```

Aulite ships with the `aulite-community` pack. Point `AULITE_RULES_DIR` (or `analysis.rulesDir`) at another directory to use a different pack or your own rules.

## What gets checked

When the proxy starts it hashes every content file, compares the result with `manifest.json`, and verifies `manifest.sig` (ECDSA P-384 / SHA-384) against the publisher keys built into Aulite. The outcome is one of:

| Status | Meaning |
|--------|---------|
| `verified` | Files match the manifest, and the manifest is signed by an Aulite publisher key |
| `untrusted` | Files match the manifest, but it is not signed by an Aulite publisher key |
| `modified` | Files differ from the manifest (changed, added or removed) |
| `unsigned` | No manifest — custom or hand-edited rules |

Nothing is blocked: custom and modified rules still load. The status is recorded, not enforced.

Content files are everything inside the pack's sub-directories. Dotfiles and files at the top level of the directory are not content, and the rule loader never reads them: a domain name must be a plain directory name (letters, digits, `-`, `_`), so rules cannot be loaded from a hidden directory or from outside the pack.

## Where the result is recorded

- **Every audit entry** stores the pack name, version, status and two digests: one computed over the rule files actually loaded, one of the manifest. Two differently edited copies of the same pack are therefore told apart. The record is part of the entry's hash, so changing it breaks the chain (`aulite verify`).
- **The Art. 12 audit report** lists which pack versions evaluated the entries of the period, and how many entries each.
- **`GET /health`** returns the pack currently loaded.

The record describes the files as inspected at startup, and the loader holds the proxy to it: every rule file is hashed again as it is read, and the proxy refuses to start if a file changed or appeared since the inspection. Restart after changing rules.

## Commands

```bash
aulite content                 # check the installed pack (exit code 1 if modified)
aulite content verify --dir ./my-rules
```

To give your own rules a manifest, so that later edits are detected:

```bash
aulite content sign --dir ./my-rules --name acme-hr --version 1.0.0 --reviewed 2026-12-01
```

`--reviewed` is the date the rules were last reviewed against the regulation. A manifest written this way is reported as `untrusted`: it proves the files have not changed since it was written, not who wrote them.

Patterns run on text that anyone can write, in the thread that serves every request. Avoid repetition inside repetition (`(\\w+\\s*)*`) and an open `.*` between two words: a text made for them can stop the proxy. Give a limit instead, as in `(?:\\w+\\s+){0,8}` and `.{0,200}`.

`aulite content sign --key <file>` and `aulite content keygen <file>` are for pack publishers. A signature only yields `verified` when its public key is in `src/rules/trusted-keys.ts`.
