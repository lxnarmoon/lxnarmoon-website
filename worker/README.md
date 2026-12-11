# Add Level worker

The website is static, so it can't safely check a login or hold a GitHub token. This small
Cloudflare Worker does both. The Add Level page sends it your Google Authenticator code; if the
code is right, it saves new levels to this repo for you (one commit per level).

Everything below uses free tiers. Nothing secret is ever stored in the repo or in the page.

## 1. Make the authenticator secret

1. Make a random base32 secret (letters A-Z and digits 2-7 only). The easiest way: open any web page,
   press F12, open the **Console** tab, paste this and press Enter (it prints 32 characters):
   `Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[b&31]).join('')`
2. In Google Authenticator choose **Add a code → Enter a setup key**, name it (e.g. "lxnarmoon
   levels"), paste the secret, and leave the type on **Time based**.
3. Keep the secret somewhere safe (a password manager). You'll paste it into Cloudflare next.

## 2. Make a GitHub token

1. GitHub → Settings → Developer settings → Fine-grained personal access tokens → **Generate new token**.
2. Repository access: **Only select repositories** → `lxnarmoon-website`.
3. Permissions: **Contents: Read and write**. Nothing else.
4. Set an expiry you're comfortable with (you'll need to make a new one when it runs out).

## 3. Create the worker

1. Cloudflare dashboard → **Workers & Pages → Create → Worker**. Name it (e.g. `add-level`) and deploy the starter.
2. **Edit code**, replace everything with the contents of `add-level-worker.js`, and **Deploy**.
3. **Storage & Databases → KV → Create** a namespace (e.g. `add-level-limits`).
4. Worker → **Settings → Bindings → Add → KV namespace**. Variable name must be exactly `RATE_LIMIT`.
5. Worker → **Settings → Variables and Secrets**:

| Name | Type | Value |
| --- | --- | --- |
| `TOTP_SECRET` | Secret | the base32 secret from step 1 |
| `GITHUB_TOKEN` | Secret | the token from step 2 |
| `ALLOWED_ORIGIN` | Text | the address your site is served from, e.g. `https://lxnarmoon.github.io` (no path; separate several with commas) |

   Optional text variables: `GITHUB_REPO` (default `lxnarmoon/lxnarmoon-website`) and `GITHUB_BRANCH` (default `main`).

## 4. Point the pages at the worker

Open `script/worker-config.js`, set `WORKER_URL` to the worker's address (it looks like
`https://add-level.<your-subdomain>.workers.dev`), and commit. The worker address is not a secret.
The Add Level page, the Add Tower page and the towers list all read it from there.

## 5. Discord announcements (optional)

When a level is added to the Extreme Demon List, or a tower to the Towers List, the worker can post the
changelog message to a Discord channel and ping a role (`@EDS Changelog` for levels, and the towers role
for towers).

1. In Discord: the channel's **Edit Channel → Integrations → Webhooks → New Webhook → Copy Webhook URL**.
2. In Cloudflare: Worker → **Settings → Variables and Secrets → Add**, type **Secret**, name
   `DISCORD_WEBHOOK_URL`, value the URL you copied. Never put it in the repo or in a chat.
3. Optional text variables: `DISCORD_ROLE_ID` (levels) and `DISCORD_TOWER_ROLE_ID` (towers) to ping a different role.

No `DISCORD_WEBHOOK_URL` means entries are still saved, just never announced. If Discord is down or the
address is wrong, the entry is still saved and the page shows the message so you can post it by hand.
Only entries added with the Add pages are announced. Editing, deleting, editing files on GitHub or
importing in bulk never posts anything.

Ties are placed alphabetically (ignoring capitals), the same rule the website uses when sorting.
**Preview announcement** (on both Add pages) shows exactly what would be posted, without saving or posting.

## 6. Towers and SCLP ratings

Towers are saved in `data/towers/` and listed in `data/_towers.json`. The tower rating from SCLP
(https://sclp.pro) is looked up by the worker from the SCLP data sheet, using the same lookup as the
spreadsheet formula (match the tower name, read the difficulty, divide by 100). The towers page shows it
live, and the Add Tower page has a **Look up on SCLP** button that fills the rating box. Towers that
aren't on SCLP keep whatever rating you type in.

The sheet has to be shared as "anyone with the link can view". If it moves, set the text variables
`SCLP_SHEET_ID` and `SCLP_SHEET_GID` (the part after `gid=` in the sheet's address).

## 7. Editing and deleting

Both Add pages have an **Edit or delete an existing ...** section. Pick an entry, change it and save, or
delete it. A change is refused if the file was changed on GitHub after you opened it, so nothing is
overwritten by accident.

**Whenever this folder's `add-level-worker.js` changes, paste the new code into the Worker
(Cloudflare → your Worker → Edit code) and Deploy.** The pages and the worker are updated separately.

## How it protects you

- Only a valid 6-digit code unlocks anything, and each code works once.
- 5 wrong codes lock that address for 15 minutes; 20 wrong codes from anywhere lock everyone for an hour.
- An unlock lasts 30 minutes, then the page asks for a fresh code.
- The worker only copies known level fields, refuses to overwrite an existing level, and only ever
  touches `data/<name>.json` (or `data/towers/<name>.json`) and the list's `data/_<list>.json`.
- If any setting is missing, the worker refuses to run instead of guessing.

**Be aware:** the page (and its `WORKER_URL`) is public, so anyone could *try* codes. The lockouts make
guessing impractical, but an attacker could deliberately trigger the global lock to keep you out for an
hour. If that happens, wait it out or clear the `fail:global` key in the KV namespace.

## Troubleshooting

- **"This site is not allowed"**: `ALLOWED_ORIGIN` doesn't match the address in your browser bar.
- **"The Add Level service is not fully set up"**: one of `TOTP_SECRET`, `GITHUB_TOKEN` or the `RATE_LIMIT` binding is missing.
- **"That code is not valid"** every time: check your phone's clock is automatic, and that the secret in Cloudflare matches the one in the app.
- **"GitHub refused the request"**: the token expired or lacks **Contents: Read and write** on this repo.


## 8. To Do List page

`pages/wishlist.html` (the To Do List page) shows the goals and checklists stored in `data/wishlist.json`. Everyone can read it.

- **Editing:** press **Edit**, enter the authenticator code (the same login as the Add pages), tick boxes, change
  progress, add goals from the presets, add checklists and levels, then press **Save changes**. Changes are saved
  as one commit to `data/wishlist.json`. Press **Lock** when you are done.
- **Security:** visitors only get disabled checkboxes. The Worker's `/wishlist/read` and `/wishlist/save` need a
  valid session, validate every field, and refuse a save if the file changed since you opened it.
- **Automatic goals:** "Top N of my list" and "Total levels beaten" count themselves from the Extreme Demon List.
- **Redeploy:** the Worker code needs to be pasted into Cloudflare again before the Edit button can load or save.

**Skipping the Discord post:** on the Add Level and Add Tower pages, tick "Don't post this to Discord" before pressing Add. The entry is saved normally but nothing is announced. The box stays ticked between adds until you untick it or reload the page, so check it before each add. It needs the updated Worker code.
