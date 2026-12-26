# Set up Drush over SSH

The Drush plugin runs [Drush](https://www.drush.org) on your Drupal site's server. Workflows connect to the server over **SSH with a key file**, run Drush there and read the result. No password or secret goes to the plugin itself: the workflow opens the connection and hands it over.

## 1. What the server needs

- **Drush** installed in the site's Composer project, so `vendor/bin/drush` exists in the project folder.
- An **SSH user** that can log in with a key and run Drush in that folder.
- Some workflows need more (Git and Composer for deploys, `tar` for files backups); each workflow's page says what it needs.

## 2. An SSH key

If you already log in to the server with a key, use that one. Otherwise, create a key on this computer and put its public half on the server:

```sh
ssh-keygen -t ed25519 -f ~/.ssh/tipeline_drupal
ssh-copy-id -i ~/.ssh/tipeline_drupal.pub deploy@example.com
```

Check that it works, and that Drush runs, before going on:

```sh
ssh -i ~/.ssh/tipeline_drupal deploy@example.com "cd /var/www/site && vendor/bin/drush status"
```

## 3. Tell Tipeline about the site

Put the site in `~/.tipeline/.env`. The single-site Drupal workflows on the hub use it when their own inputs are empty:

```sh
DRUSH_SITE_URI=https://example.com
DRUSH_SSH_HOST=example.com
DRUSH_SSH_USER=deploy
DRUSH_SSH_KEY_PATH=/Users/you/.ssh/tipeline_drupal
DRUSH_PROJECT_DIR=/var/www/site
```

| Value | What it is |
|---|---|
| `DRUSH_SITE_URI` | The site's address. Used for login links and for checking the home page and its certificate. |
| `DRUSH_SSH_HOST` | The server to connect to. |
| `DRUSH_SSH_USER` | The SSH user. |
| `DRUSH_SSH_KEY_PATH` | The full path of the private key on this computer. |
| `DRUSH_PROJECT_DIR` | The Composer project folder on the server, the one with `vendor/bin/drush`. |
| `DRUSH_SSH_PASSPHRASE` | Only if the key has a passphrase. It's always read from `.env`, never typed into a workflow. |

Restart Tipeline after changing `.env`.

## 4. More than one site

For a single site, `.env` is enough. To look after several, list them in a Google Sheet and use **Drupal: Check all sites** or the **Drupal Ops** app: each row has its own SSH settings, and every key's passphrase is still `DRUSH_SSH_PASSPHRASE` in `.env`, so the sheet holds no secrets.
