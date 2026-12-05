# Cap Room · Premier GM League

The league's own app. `index.html` is the landing page and `app.html` is the app.

## Two ways to host it

**Static site (what runs today).** Any static host serves the files as they are. Scores, lineups and standings come live from Sleeper; contracts are the snapshot built into `app.html`. The League office shows as closed.

**League server (sign-in, contract table, transaction log, trades, chat).** `server.js` serves the same files and adds the `/api` routes. It needs Node 20 or newer and a Postgres database.

Render web service settings:

| Setting | Value |
|---|---|
| Build command | `npm install` |
| Start command | `npm start` |
| `DATABASE_URL` | the Postgres connection string |
| `SESSION_SECRET` | any long random string (keeps owners signed in) |
| `ADMIN_KEY` | a passphrase only the commissioner knows |
| `NODE_ENV` | `production` |

On first start the server creates its tables and imports `seed.json` (220 contracts, dead money, the eight owners). Then open the app, go to **Office → Commissioner: first-time setup**, enter the admin key, and send each owner the personal link it shows.

## Files

- `app.html`, `index.html`, `og.jpg`, icons, `manifest.webmanifest`, `sw.js`: the site
- `server.js`, `package.json`, `seed.json`: the league server
