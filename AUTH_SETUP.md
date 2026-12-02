# Google Play authentication backend

This project does not use `auroraoss.com` as a default third-party backend.

Configure one of these Cloudflare Worker options:

1. Direct Google authentication (recommended for a private/self-hosted deployment): set Worker secrets `GOOGLE_ACCOUNT_EMAIL` and `GOOGLE_AAS_TOKEN`. Use a dedicated throwaway Google account. The AAS token must start with `aas_et/`.
2. Custom dispenser: set Worker variable `PLAY_DISPENSER_URL` to your own HTTPS Aurora-compatible dispenser endpoint.

The public frontend never receives either Cloudflare secret. `/api/health` only exposes the active mode (`direct-google`, `custom-dispenser`, or `unconfigured`).


The deployed entrypoint is `worker/site-worker-v2.js`. An explicit request to `/api/auth?mode=anonymous` may use the Aurora public dispenser (or the configured `PLAY_DISPENSER_URL`). Normal authentication still requires explicit configuration. Public deployments must not use a personal Google account: the existing protocol returns a scoped Play bearer token to the browser. Restrict access to private direct-auth deployments. The endpoint does not expose the master AAS token.
