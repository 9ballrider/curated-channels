# Curated Channels

Build your own YouTube channels from the creators you choose, then browse and search only their videos.

- Group creators into channels, like "AI" or "Woodworking"
- Search a channel's whole video history by title, tags and description
- Pick up where you left off: progress is saved, and videos count as watched at 90%
- Share a channel with friends by exporting it to a file

## Using it

Open the app, add a free YouTube Data API key (the app walks you through getting one), then make a channel and paste in creator links.

Everything stays in your own browser: your API key, your channels and your watch history. The app only talks to YouTube.

## Versions

The version number shows at the bottom of the sidebar; click it to see what changed. Each release is listed on the [Releases page](https://github.com/9ballrider/curated-channels/releases).

To publish a new version:

1. Add an entry at the top of `CHANGELOG` in `app.js`.
2. Put the same number in `version.txt`.
3. Commit, tag it `vX.Y.Z`, and push. GitHub Pages updates the site within a minute.

## Running it locally

Run any static file server in this folder (for example `python -m http.server 8787`) and open it at `http://localhost:8787`.
YouTube's player doesn't work when `index.html` is opened directly as a file.
