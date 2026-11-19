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
3. Set the function time limit to 30 seconds or more. A submit through the relay can take about 20
   seconds; a shorter limit cuts it off while the order may already be at the shop.
4. Deploy (below), then check `/api/health` and make one test call.

## Redeploy after a change

Backend or dashboard:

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

This restarts the worker. Example: switch to ElevenLabs by setting `TTS_PROVIDER=elevenlabs`,
`ELEVEN_API_KEY` and `ELEVEN_VOICE_ID`.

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
