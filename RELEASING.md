# Versioning and Releases

## Version numbers

Aulite follows [Semantic Versioning](https://semver.org): `MAJOR.MINOR.PATCH`.

- **PATCH** — fixes only. Nothing an operator has to change.
- **MINOR** — new features. Until 1.0, a minor release may also contain breaking changes; they are listed under "Changed" or "Removed" in the changelog.
- **MAJOR** — breaking changes, from 1.0 onward.

Content packs are versioned separately, by date: `YYYY.MM.N` (for example `2026.12.0`). Rule content follows the regulation, not the code, so a new pack does not need a new engine release.

## Codenames

Every minor line has a codename. Patch releases keep it: 0.5.0, 0.5.1 and 0.5.2 are all "Annals".

Codenames are instruments of record and proof — the things people have used to make a record trustworthy — taken in alphabetical order, so the name alone tells which release is newer.

| Line | Codename | What it is |
|------|----------|------------|
| 0.5 | **Annals** | A record of events kept year by year |
| 0.6 | **Brief** | A written statement of the facts and arguments of a case |
| 0.7 | **Charter** | A written grant of rights by an authority |
| 0.8 | **Docket** | The official list of proceedings before a court |
| 0.9 | **Exhibit** | A document or object produced as evidence |
| next | **Folio** | A numbered leaf of a ledger or manuscript |
| | **Gazette** | An official journal that publishes legal notices |
| | **Hallmark** | The official stamp certifying the purity of gold or silver |
| | **Indenture** | A deed cut along a wavy line, so that matching halves prove it is genuine |
| | **Jurat** | The clause on an affidavit stating when, where and before whom it was sworn |

After Jurat, continue alphabetically with a name of the same kind. The next unused name goes to the next minor line, whatever its number: if 0.6 is followed by 1.0, 1.0 takes the name after 0.6's.

The codename lives in the `codename` field of `package.json`. It appears in the startup banner, in `aulite version`, in the changelog heading and in the tag message.

## Release checklist

1. Move the entries under "Unreleased" in `CHANGELOG.md` to a new heading: `## X.Y.Z "Codename" — YYYY-MM-DD`.
2. Set `version` in `package.json` and `package-lock.json`. On a new minor line, set `codename` to the next name in the table.
3. Run `npm test` and `npm run build`.
4. Commit as `Release vX.Y.Z`.
5. Merge into `main`.
6. Tag the commit on `main`: `git tag -a vX.Y.Z -m 'Aulite X.Y.Z "Codename"'`.
7. `git push origin main vX.Y.Z`.
8. Publish the release page from the changelog section: `gh release create vX.Y.Z --verify-tag --title 'vX.Y.Z "Codename"' --notes-file <section>`. Links to files in the notes must be absolute.
9. The pushed tag starts the workflow `Release image`: it tests the tag, builds the container image for amd64 and arm64, publishes it to Docker Hub as `X.Y.Z`, `X.Y` and `latest`, and checks what it published (`scripts/smoke-image.sh`). It needs the repository secret `DOCKERHUB_TOKEN`, a Docker Hub access token with Read & Write permission.
