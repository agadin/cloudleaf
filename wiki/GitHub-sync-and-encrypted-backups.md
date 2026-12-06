# GitHub sync and encrypted backups

Cloudleaf talks to GitHub with a **fine-grained personal access token** (PAT) that you paste once. The token is
validated, stored encrypted (AES-256-GCM, with a key derived from the `GITHUB_TOKEN_KEY` secret), and only used to push
from Cloudleaf to GitHub. Sync is one-way: Cloudleaf pushes; it does not pull changes made on GitHub.

## Create the token

Create a fine-grained personal access token on GitHub. The link in Cloudleaf's GitHub form opens GitHub's token
page with the permissions pre-filled. Give the token:

| Setting | Value |
|---|---|
| Repository access | The repositories Cloudleaf should push to (including the backup repository), or All repositories |
| Contents | **Read and write** |
| Metadata | Read-only (automatic) |
| Administration (optional) | Read and write, All repositories: only if Cloudleaf should create repositories for you |

Without *Administration*, create the repository on GitHub first and link it.

Never change `GITHUB_TOKEN_KEY` after tokens are stored, or they become unreadable.

## Push a project to GitHub

Open a project and use the editor's **GitHub** panel:

1. Paste the token (once per account).
2. Link an existing repository, or let Cloudleaf create one (needs *Administration*). The first push follows.
3. **Push now** pushes the current state. Optionally set a schedule (off, hourly or daily) and the branch.
4. Unlink the project to stop.

The overview shows recent GitHub commits and the push status. Scheduled pushes run from Durable Object alarms, on
Cloudflare and on Docker alike. The Mac app's local server runs the same GitHub sync, with the token stored
encrypted in its local database.

## Backup repository (all projects, plain files)

The same GitHub panel has a **Backup repository** section: it pushes every project into one repository, each under
`projects/<name>/`, skipping unchanged projects. The repository must exist and be included in the token's
repository access.

## Encrypted backups (all projects)

**Settings → Backups** pushes encrypted archives of all projects to a GitHub repository, on a schedule or on
demand, and restores from the same page.

- Format: `.clbak` archives encrypted with **AES-256-GCM**. Large backups are split into parts
  (`.clbak.part001`, …) with a `manifest.json` that lists them with SHA-256 checksums.
- Repository: pick an existing one, or let Cloudleaf create a private repository (needs *Administration*). The
  token needs *Contents: Read and write* on it.
- Key modes:
  - **Recovery key** (stored encrypted on the server under a key derived from `BACKUP_KEY_WRAP`): the key is shown **once** at
    setup; save it and confirm. Scheduled backups (daily or weekly; daily is the default) need this mode.
  - **Passphrase** (not stored): you enter it for each backup, so scheduled backups are off.
- Retention: keep the last N backups in the repository (default 10); older ones remain in git history.
- You can rotate the key (a new recovery key is shown once) or turn backups off (the GitHub data is left alone).

Keep the recovery key or passphrase somewhere safe: without it the backups cannot be decrypted. Never change
`BACKUP_KEY_WRAP` after backups are set up.

## Restore

**In Cloudleaf**: Settings → Backups → restore a backup from the repository, or upload a `.clbak` file, using the
stored key, a recovery key or a passphrase.

**Without Cloudleaf**: download the files from the backup repository and run the offline decryptor
[tools/clbak-decrypt.mjs](https://github.com/agadin/cloudleaf/blob/main/tools/clbak-decrypt.mjs) (Node.js 18+, no
dependencies). It writes the plain zip archive of all projects.

```sh
node tools/clbak-decrypt.mjs --key <recovery key>      [--out backup.zip] cloudleaf-<time>.manifest.json
node tools/clbak-decrypt.mjs --passphrase <passphrase> [--out backup.zip] cloudleaf-<time>.manifest.json
```

The input can be:

| Input | Meaning |
|---|---|
| `cloudleaf-<time>.manifest.json` | Recommended. Reads the listed parts from the same folder and verifies their checksums. |
| `cloudleaf-<time>.clbak.part001` | This part and the following `.part002`, `.part003`, … |
| `cloudleaf-<time>.clbak` | A single file (for example parts joined with `cat`). |

To keep secrets out of your shell history, set `CLBAK_KEY` or `CLBAK_PASSPHRASE` in the environment instead; with
neither, the tool asks for the key on the terminal. Any modification, reordering or truncation of the data makes
decryption fail.

## Other backups

- **Cloudflare**: D1 has Time Travel (`npx wrangler d1 time-travel restore <name> --timestamp …`), and each
  project's history lives in its Durable Object.
- **Docker**: back up the data volume ([Self-hosting with Docker](Self-hosting-with-Docker#backups-and-restore)).
