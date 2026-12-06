# TURN provider setup

## Provider facts (Metered)

The implementation uses Metered's credential-scoped **Get TURN Credential** API. It returns an ICE-server array from `GET https://<app>.metered.live/api/v1/turn/credentials?apiKey=...`. Metered documents this API key as scoped to one TURN credential and says it can be used in a browser; this Worker keeps it server-side anyway. The account-wide Secret Key is not used by the request path.

Metered's account and plan determine the available bandwidth, credential limits, and charges. Those values have not been verified for this project because no Metered account/dashboard was available. Check the TURN Server → Analytics page and the account's plan before enabling the provider. Analytics reports relayed traffic in both directions combined and supports 1 hour through 90 day dashboard ranges.

Metered documents that newly created credentials can take up to two minutes to propagate and recommends creating/rotating them ahead of calls. For that reason `/api/turn` does not create credentials on demand. Use a dashboard-created credential or a separately managed rotation process, then provide its credential API key to the Worker. A fixed credential remains usable until disabled/deleted or expired in the provider dashboard.

## Configure

The checked-in configuration sets `ICE_PROVIDER=metered`; `ICE_PROVIDER=stun` is the kill switch. Setup:

1. Create a TURN credential in the Metered dashboard and copy its credential API key (not the account Secret Key).
2. Set `METERED_APP` to the app subdomain without `.metered.live`.
3. Store the key as a Worker secret: `npx wrangler secret put METERED_API_KEY`.
4. Set `ICE_PROVIDER=metered` in Wrangler vars and deploy. Keep `APP_TURN_MESH` unset so lobby mesh connections remain STUN-only; game connections use the fetched TURN list.
5. Check Metered Analytics and configure any usage alerts available for the selected plan. Record plan-specific quota and alert thresholds here after checking the account.

On any provider error or malformed response, `/api/turn` returns HTTP 200 with public STUN only. Set `ICE_PROVIDER=stun` and redeploy to stop requesting Metered credentials. Client requests share cached ICE credentials for half the advertised TTL; failures are cached for at most 30 seconds. `/api/turn` also has a 10 requests/minute per-IP limit in addition to the general API limit.

## Alternatives considered

- Xirsys: managed TURN with credential/API-based integration.
- Twilio Network Traversal: managed TURN credentials through Twilio's API.
- coturn on a VPS: full operational control, with server maintenance and bandwidth responsibility.

Metered was selected for the initial integration because the plan names it as the preferred example and its REST API returns WebRTC ICE-server configuration directly. The account owner still needs to confirm the plan and costs before rollout.

## Verify the live configuration

A missing or wrong `METERED_API_KEY` is silent: `/api/turn` still answers 200 with public STUN only. Run:

```bash
npx wrangler secret list                      # METERED_API_KEY must be listed
node scripts/check-turn.mjs https://<worker>  # exit 0 = TURN returned, 2 = STUN only
```

The script prints server hosts and the ttl, never credentials. A ttl of 60 s or less means the provider call failed and the fallback is being served. It cannot pass Turnstile, so use a browser if `TURNSTILE_SECRET` is set.
