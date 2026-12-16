# Chippy Clipper

Your own copy. One small server, no database and nothing to install besides Node.

## Try it on your computer

1. Install Node 18.15 or newer from nodejs.org.
2. In this folder run `node server.js`.
3. It prints a band key. Open `http://localhost:3000/#THE-KEY`, type a name, go.

## Put it online

Any host that runs a Docker container **and gives it a permanent disk** works (Railway, Fly.io, Render, a VPS). A static host such as Netlify can't run it on its own.

Railway, step by step:

1. Put this folder in a private GitHub repo.
2. In Railway: New Project, deploy from that repo. It finds the Dockerfile.
3. Add a **volume** to the service with the mount path `/data`. Without it, every redeploy erases your recordings.
4. Under Variables add `BAND_KEY`, a secret of 8 or more letters, numbers or dashes.
5. Under Settings, Networking, generate a domain, or add your own (for example `clips.yoursite.com`).
6. Your band link is `https://your-domain/#YOUR-BAND-KEY`.

The address has to be **https**. Browsers only allow the audio conversion used for uploads on https or localhost.

## Settings

| Variable | What it does |
| --- | --- |
| `BAND_KEY` | The secret at the end of the band link. Change it to sign everyone out and make a new link. |
| `MAX_GB` | Storage limit. Default 20. The real free space on the disk also counts. |
| `DATA_DIR` | Where everything is saved. Default `./data`, or `/data` in Docker. |
| `PORT` | Default 3000. |

## Who can do what

Anyone with the band link can listen, upload, mark, comment and delete, under any name they type. There are no separate accounts, so a name is not proof of who someone is. Typing the same name on another device makes you the same person there.

## Backups

Everything lives in the data folder. Copy that folder and you have it all. There is no other backup, so keep your original recordings.

## Other people's code in here

mediabunny (MPL-2.0), lamejs (LGPL-3.0) and fflate (MIT), unmodified, in `public/`. The font comes from Google Fonts.
