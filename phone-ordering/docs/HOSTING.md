# Hosting

Calls go Twilio → LiveKit Cloud (voice worker) → Vercel (backend and dashboard) → the POS relay →
Cassidy's POS hub. The backend's database is Neon Postgres. Nothing runs on a laptop.

| Piece | Where | Notes |
|---|---|---|
| Staff dashboard and API | Vercel project `cassidys-phone-ordering` | https://cassidys-phone-ordering.vercel.app ; entry `app/vercel_app.py` |
| Database | Neon (Vercel Marketplace) | `DATABASE_URL`; Vercel dashboard → Storage |
| Voice worker | LiveKit Cloud agent `cassidys-phone` | project and agent ids in `deploy/voice/livekit.toml` |
| Relay | The POS's hosted ordering service | built, not deployed; its URL becomes `HUB_BASE_URL` |
| Retention job | Vercel cron `/api/cron/retention`, 11:00 UTC | protected by `CRON_SECRET` |

Logins for the hosted dashboard are in `.env.hosting` on the owner's computer (never committed).
Paste the `owner:` token (admin) or `frontcounter:` token (staff) at the login screen.

## Before the first hub-mode deploy

1. In the Vercel project add `POS_MODE=hub`, `HUB_BASE_URL` (the relay URL) and `HUB_API_KEY`
   (the relay's agent key; secret). Keep `AI_MODE=test_only` and `HUB_TEST_ORDERS=false` unless
   the relay points at a development hub.
2. Remove the leftover variables of the removed build: every application variable that
   `.env.example` no longer lists (Neon's `POSTGRES_*`, `PG*` and `*NEON*` variables stay).
3. The function time limit is 60 seconds (`vercel.json`, keyed by the entrypoint file
   `app/vercel_app.py`). After the first deploy, check the function's Max Duration in the Vercel
   dashboard shows 60 s: a shorter limit cuts a submit off while the order may already be at the shop.
4. Deploy (below), then check `/api/health` and make one test call.

## Redeploy after a change

Backend or dashboard: **merge to `main`**. Vercel deploys `main` to production and builds a preview
for every other branch. Every build runs `scripts/vercel_build.sh`: it builds the dashboard (the app
serves it from `dashboard/dist`) and, on production builds only, runs `scripts/db_migrate.py`
(additive; a failure fails the build, so production keeps the previous deployment). Preview builds
print the hosted database's state (`DB_STATUS` lines in the build log) and change nothing; they use
the same database as production.

By hand, from a computer with the Vercel CLI logged in (the same build step runs):

```bash
scripts/deploy_vercel.sh            # production
scripts/deploy_vercel.sh --preview  # preview URL only
```

Voice worker (playbook and menu changes do not need this; they come from the backend and the hub):

```bash
scripts/stage_voice.sh && cd deploy/voice && lk agent deploy .
```

## Change a worker secret (API key, model, voice, transfer number)

Edit `.env.livekit` on the owner's computer (never committed), then:

```bash
cd deploy/voice && lk agent update-secrets --secrets-file ../../.env.livekit --overwrite
```

This restarts the worker. The voice is ElevenLabs only: `ELEVEN_API_KEY` (Text to Speech access),
`ELEVEN_VOICE_ID`, optionally `ELEVEN_VOICE_ID_ES` and `ELEVEN_MODEL`. A worker without
`ELEVEN_API_KEY` hands every call to `HUMAN_TRANSFER_NUMBER`. `TTS_PROVIDER`, `CARTESIA_API_KEY`,
`TTS_VOICE_EN` and `TTS_VOICE_ES` are no longer read: remove them from `.env.livekit`.

## Check health

```bash
curl https://cassidys-phone-ordering.vercel.app/api/health
cd deploy/voice && lk agent status && lk agent logs
```

## Roll back

- Worker: `cd deploy/voice && lk agent versions`, then `lk agent rollback`.
- Backend: Vercel dashboard → Deployments → previous deployment → Promote (or `vercel rollback`).
- Emergency: dashboard → AI controls → **Turn AI OFF now**. Calls then go to the human transfer
  number.

## Notes

- Hosted settings live in the Vercel project's environment variables (`vercel env ls`) and the
  LiveKit agent's secrets (uploaded from `.env.livekit`). The integration key never goes into code, chat or
  a command line.
- Don't run a local worker (`python -m app.voice.worker dev`) while the hosted one is live. Both
  register as `cassidys-phone` and would split calls between them.
