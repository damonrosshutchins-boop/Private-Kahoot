# Private Kahoot

A private, password-gated proxy for [the Kahoot client](https://clients.x-network.lol/kahoot).

The gateway asks for a password, then opens the client through a service-worker
proxy. The proxy transport is a dedicated Bare Worker
(`https://private-kahoot-bare.damonrosshutchins.workers.dev/`); GitHub Pages
only serves the static page and proxy assets.

## How it works

- `index.html` is the password gate. The password is checked against a SHA-256
  hash in the page, then the service worker is unlocked for this browser.
- `sw.js` stores the unlocked state in Cache Storage and refuses top-level
  navigation to the proxy prefix until it is unlocked.
- `services/dynamic/` contains the self-hosted Dynamic proxy worker and client.
  The Pages workflow copies it to `/work/`.

## Deploy

Push to `main`; `.github/workflows/pages.yml` rebuilds and deploys the Pages
site. GitHub Pages must be set to **GitHub Actions** as its source. Deploy the
Bare transport separately from `bare-worker/` with Wrangler.

## Limitations

The outer Kahoot launcher and its game iframe URL are proxied. The launcher is
itself a client wrapper and some scripts, analytics, or API calls it creates at
runtime may still load directly from `x-network.lol` or `clients-kahoot.x-network.lol`;
the proxy only sees requests that pass through its prefix. If those hosts are
blocked on the current network, the launcher can render while the game itself
fails to start.

## Security note

This is a casual access gate, not server-side authentication. Anyone who can
run JavaScript in the page, or write the same Cache Storage entry from the
browser console, can bypass the gate. The password hash is not stored in plain
text, but it is still public in the page source. Use a server-side login if the
content needs real access control.
