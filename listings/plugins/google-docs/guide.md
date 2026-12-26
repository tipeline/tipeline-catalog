# Set up Google Docs

The Google Docs plugin works with your own Google account. Tipeline signs in for each workflow with your own **Google Cloud OAuth client**, so your data goes straight from Google to your computer. Setting one up is free and takes about ten minutes, and one client covers every Google plugin: if you've already set it up for another one, only step 2 is new.

## 1. Create a Google Cloud project

1. Open [console.cloud.google.com](https://console.cloud.google.com) and create a project, or pick one you have.
2. Go to **APIs & Services → OAuth consent screen**. Choose user type **External**, then add your own Google account under **Test users**.

## 2. Turn on the API

In **APIs & Services → Library**, enable both the **Google Docs API** and the **Google Drive API**: Docs needs Drive too.

## 3. Create the OAuth client

1. Go to **Credentials → Create credentials → OAuth client ID**, and pick **Desktop app** as the type. It allows the `http://localhost:3000/oauth2callback` redirect Tipeline uses.
2. Put the client ID and secret in `~/.tipeline/.env`:

```sh
GOOGLE_CLIENT_ID=xxxxxxxx.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=xxxxxxxx
```

## 4. Sign in once (optional)

In Tipeline, open **Variables** and create a global variable named `googleDocsToken`, type **OAuth Token**, with no value. Workflows save your sign-in there and reuse it between runs. Without it a workflow still runs, but asks you to sign in every time.

All the Google Docs workflows on this hub use the same variable and the same scope (`documents` + `drive`), so they share one sign-in.

## 5. First run

The first run opens Google's sign-in in your browser.

- **"Google hasn't verified this app"** is normal for an app in testing: click **Continue**.
- While the app is in testing, a sign-in lasts **7 days**, then you're asked again.
