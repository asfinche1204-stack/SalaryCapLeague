# Cap Room

League app prototype for the Premier GM League. Single-file static site, no build step.

- `index.html` is the landing page with the interactive walkthrough.
- `app.html` is the whole app (fonts and data are inside it).
- `og.png` is the link-preview image.
- `render.yaml` lets Render deploy it as a static site.

## Deploy on Render
1. Render → New → Static Site → connect this repo.
2. Build command: leave blank. Publish directory: `.`
3. Deploy.

Contracts come from the league sheet, standings and weekly scores from Sleeper (through Week 12). Live scoring is simulated.
