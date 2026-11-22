# Set up your Drupal site

The Drupal plugin talks to your site through **JSON:API**, a module that ships with Drupal
core (8.7 and later, including Drupal 10 and 11). It's off by default, and when you turn it
on it only allows reading. Here's how to switch it on, allow writes, and give Tipeline an
account to sign in with. It takes about five minutes and needs an administrator account.

## 1. Turn on JSON:API and HTTP Basic Authentication

1. In your site's admin, go to **Extend** (`/admin/modules`).
2. Tick **JSON:API** and **HTTP Basic Authentication**, both under *Web services*. Drupal
   also turns on **Serialization**, which JSON:API needs.
3. Click **Install** at the bottom of the page.

<!-- Screenshot: Extend page with JSON:API and HTTP Basic Authentication ticked (extend-modules.png) -->

If you use Drush, this does the same thing:

```sh
drush pm:install jsonapi basic_auth -y
```

## 2. Allow creating, updating and deleting

JSON:API starts out read-only. The *Get Content* action works without changing this, but
*Create*, *Update* and *Delete Content* won't.

1. Go to **Configuration → Web services → JSON:API** (`/admin/config/services/jsonapi`).
2. Choose **Accept all JSON:API create, read, update, and delete operations**.
3. Click **Save configuration**.

<!-- Screenshot: JSON:API settings page with "Accept all ... operations" selected (jsonapi-settings.png) -->

With Drush:

```sh
drush config:set jsonapi.settings read_only 0 -y
```

## 3. Pick the account Tipeline signs in as

Tipeline can do whatever this account is allowed to do on the site. Using a dedicated user
with its own role is best, so you can see what it changed and remove its access in one place.

1. Go to **People → Roles** (`/admin/people/roles`), add a role such as *Tipeline*, and on
   its **Permissions** page grant what your workflows need. For articles that's
   *Article: Create new content*, *Article: Edit any content* and *Article: Delete any
   content*, plus *View published content*.
2. Go to **People → Add user** (`/admin/people/create`), create the user, and give it that role.

<!-- Screenshot: role permissions page with the Article permissions ticked (role-permissions.png) -->

## 4. Check that it works

Open `https://your-site.example/jsonapi` in a browser. You should see JSON that lists the
site's resources, such as `node--article`. A "Page not found" means JSON:API isn't on yet.

To check the sign-in too, run this in a terminal, with your site and the account from step 3:

```sh
curl -u 'tipeline-user:password' 'https://your-site.example/jsonapi/node/article?page[limit]=1'
```

You should get back one article (or an empty `data` list if the site has none). A `403`
means the account is missing a permission; a `401` means the user name or password is wrong.

## 5. Connect Tipeline

Put the site address and the account in `~/.tipeline/.env`:

```sh
DRUPAL_BASE_URL=https://your-site.example
DRUPAL_USER=tipeline-user
DRUPAL_PASS=the-password
```

Workflows turn the user name and password into a sign-in with the built-in **API → Basic
Auth** step and pass the result to every Drupal action as `Basic {{ drupalAuth }}`.

**Use HTTPS.** Basic authentication sends the password with every request, so only use it
with a site served over `https://`.

## Using OAuth instead

If your site uses the contributed [Simple OAuth](https://www.drupal.org/project/simple_oauth)
module, skip HTTP Basic Authentication. Get a token with the built-in **API → Auth** step and
pass `Bearer {{ token.access_token }}` as the `auth` param instead. The plugin sends whatever
you give it as the `Authorization` header.
