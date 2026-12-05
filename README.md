# Santa Shuffle

Secret Santa group draw. The organizer creates a group, members join with gift hints, and the server draws names so nobody draws themselves. Built for Netlify Unwrapped, Track 1, theme Gifting.

## How it works

1. The organizer creates a group and shares the link.
2. Members join with their name and up to 3 gift hints.
3. The organizer locks the group, then runs the draw.
4. Each member gets a secret link that reveals only their own recipient and that recipient's hints.

## Tech

- **Netlify Server** (`netlify/server/index.ts`) is the backend. It exports a handler with the `(req, context) => Response` signature and handles every API route under `/api/*`: create group, join, lock, draw, reveal.
- **Netlify Blobs** (`getStore("santa-shuffle")`) persists groups, members, and assignments. No setup needed.
- The frontend is static HTML, CSS, and JS in `public/`, published as-is. `netlify.toml` sets the publish folder and `NODE_VERSION = "24"`.

## Rules enforced server side

- One draw per group, and only after the group is locked.
- The draw is a derangement (Sattolo's algorithm), so nobody draws themselves.
- Member and organizer tokens are unguessable random values. A reveal token shows only its own assignment.
- No joining or hint changes after lock. Group names, member names, and hints are length limited and sanitized.

## Local development

```sh
npm install
npm run typecheck   # tsc --noEmit
npm test            # end-to-end tests over real HTTP, in-memory Blobs stand-in
```

See `TESTS.md` for the test evidence.
