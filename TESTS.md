# Santa Shuffle test evidence

Test command: `npm test` (runs `tests/run-tests.mjs`).

The suite starts the real Netlify Server handler over real HTTP on localhost, using an in-memory store with the same interface as Netlify Blobs (`SANTA_STORE=memory`), then serves `public/` over HTTP and checks the pages.

Result on 5 Dec 2026: **40 passed, 0 failed**.

What was tested:

- Health endpoint answers 200.
- Group creation: blank name rejected (400), overlong name rejected (400), valid create returns 201 with an unguessable organizer token.
- Group and member names are sanitized (angle brackets stripped).
- Joining: valid joins return 201 with unguessable member tokens, 4 hints rejected (400).
- Public group view hides tokens, hint text, and assignments; member count is correct.
- Reveal before the draw is rejected (409).
- Lock with a wrong organizer token is rejected (403); lock with the right token works.
- Draw before lock is rejected (409); joining after lock is rejected (409).
- Draw succeeds once; a second draw is rejected (409).
- Reveal with each of the 3 member tokens returns only that member's recipient and hints, and nobody draws themselves (derangement verified).
- Reveal with a wrong token is rejected (404).
- Static folder: `/`, `/app.js`, `/styles.css` all return HTTP 200, and the main page contains the Santa Shuffle title.

## Stale-reading store simulation (section 10)

Production Netlify Blobs reads can return stale values for seconds after a write. The server does read-modify-write with full overwrites, so rapid sequential requests could permanently lose updates. Live evidence: group SR4JFleoDDJr had 3 members join (Ana, Budi, Cici), then lock, then draw; the final stored state had only Ana and Cici, locked and drawn. Budi's join was lost, and a join after lock (Dedi) returned 201 instead of 409, then Dedi's join was also lost by the draw overwrite.

`SANTA_STORE=stale` selects a test store that hides each changed write for 3 reads before it converges (re-writing identical content does not re-arm the lag). Section 10 replays the production scenario against it: create, three joins, public view, lock, join after lock (409), draw, second draw (409), reveal for all three members with the derangement holding, and a final member count of 3. All 11 stale checks pass.

The fix it guards: every mutation (create, join, lock, draw) now uses verify-after-write with idempotent retry (`saveGroupVerified` in `netlify/server/index.ts`). Before the first save it reloads the freshest state and applies the mutation to it; after every save it re-reads and compares, and on mismatch it reloads, re-applies idempotently, and retries with backoff (up to 8 attempts). If the fresh state no longer allows the mutation, the original error is returned (409 locked/full, 400 too few, 409 not locked); if the write cannot converge, the endpoint answers 503 "Storage is temporarily unavailable, please try again".

Type check: `npx tsc --noEmit` passes with no errors.
