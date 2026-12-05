# Santa Shuffle test evidence

Test command: `npm test` (runs `tests/run-tests.mjs`).

The suite starts the real Netlify Server handler over real HTTP on localhost, using an in-memory store with the same interface as Netlify Blobs (`SANTA_STORE=memory`), then serves `public/` over HTTP and checks the pages.

Result on 5 Dec 2026: **29 passed, 0 failed**.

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

Type check: `npx tsc --noEmit` passes with no errors.
