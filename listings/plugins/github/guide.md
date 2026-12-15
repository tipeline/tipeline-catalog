# Set up GitHub

The GitHub plugin signs in with a **personal access token**: a password for workflows that
only reaches the repositories and permissions you pick. Creating one takes a couple of
minutes on github.com.

## 1. Create a fine-grained token

1. Open [github.com/settings/personal-access-tokens](https://github.com/settings/personal-access-tokens)
   (Settings → Developer settings → Personal access tokens → **Fine-grained tokens**) and
   click **Generate new token**.
2. Give it a name (for example "Tipeline") and an expiration. When it expires, workflows
   fail with "Bad credentials" until you put a new one in `.env`.
3. **Resource owner:** your account, or an organization you belong to (see
   "Organizations" below).
4. **Repository access:** **Only select repositories**, and pick the ones your workflows
   use. "All repositories" works too, but gives every workflow reach into all of them.
5. **Permissions** → **Repository permissions**: set what your workflows need (table
   below). **Metadata: Read** is added on its own.
6. Click **Generate token** and copy it (`github_pat_…`). GitHub shows it only once.
7. Put it in `~/.tipeline/.env` (workflows read it on their next run):

```sh
GITHUB_TOKEN=github_pat_...
```

Workflows read it as `{{ _env.GITHUB_TOKEN }}`. If the token leaks, open it on the same page
and click **Regenerate token** (or delete it).

## 2. Pick the permissions

| Actions | Repository permission |
|---|---|
| Issues: create, get, search, list, update, comment, edit comment, lock, unlock | **Issues**: Read and write (Read for get, search and list only) |
| Pull requests: create, get, update, list; reviews | **Pull requests**: Read and write |
| Files, branches, merging pull requests, releases, license, community profile | **Contents**: Read and write (Read for reading only) |
| Run, list, enable and disable Actions workflows, list runs | **Actions**: Read and write |
| Committing files under `.github/workflows/` | **Workflows**: Read and write |
| Popular pages and referrers (traffic) | **Administration**: Read |

Get repository and List repositories only need Metadata. A step that lacks a permission
fails with "Resource not accessible by personal access token": open the token, add the
permission, and save. The token keeps its value, so `.env` stays the same.

GitHub answers **404 Not Found** for repositories the token can't see, not 403. If a step
says "Not Found", check the repository name and that it's in the token's repository list.

## Repositories, issues and pull requests

- **Repository** takes `owner/name` or the repository's link
  (`https://github.com/acme/website`).
- **Issue** and **Pull request** take a number with the repository, or the full link
  (`https://github.com/acme/website/issues/42`), which carries the repository too.
- Pull requests are issues on GitHub, so **Add comment** works on both. **Update pull
  request** closes and reopens them, and **Merge pull request** merges them.
- **Search issues** takes GitHub's search syntax across repositories; **List issues** filters
  one repository by state, labels, assignee and date. Both can take a few seconds to include
  an issue that was just opened, so a workflow that opens one and lists right after may not
  see it yet. **Get issue** always finds it.

## Reviews

**Create review** comments, approves or requests changes. GitHub doesn't let anyone approve
or request changes on their **own** pull request, so a token of the person who opened it can
only comment. To approve automatically, use a token of a different account (for example a
bot account with access to the repository).

## Actions workflows

- **Trigger workflow** only works on workflows with an `on: workflow_dispatch` trigger. It
  runs on the default branch unless you name another.
- **Disable workflow** stops it from running on any trigger (push, schedule…) but keeps its
  file and history. **Enable workflow** turns it back on.
- GitHub turns off scheduled workflows in public repositories with no activity for 60 days;
  Enable workflow turns them back on.

## Organizations

To reach an organization's repositories, choose the organization as **Resource owner** when
you create the token. Some organizations must approve fine-grained tokens first: the token
shows as "pending" until an owner approves it under the organization's **Settings** →
**Personal access tokens**.

**Invite to organization** needs a token whose resource owner is the organization, with the
organization permission **Members: Read and write**, and you must be an owner there. GitHub
emails the invitation; cancel it under the organization's **People** → **Invitations**.

## Not covered

- GitHub Enterprise Server: the plugin talks to github.com only.
- Workflow usage (billable minutes): GitHub is closing that endpoint down.
- Deleting issues: GitHub's REST API can't. Close them, or delete them on github.com.
