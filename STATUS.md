# Status

Updated Dec 2, 2026. A session updates this before it ends.

## Now
- `phone-ordering/`: Vercel `cassidys-phone-ordering` builds from here (Root Directory `phone-ordering`), checked Dec 2.
- `pos/`: the switch (Dec 2): `pos/` matches cassidys-pos main exactly; its CI is now `.github/workflows/pos-ci.yml`
  (runs inside `pos/`, only when `pos/` changes) and Dependabot watches `pos/`. The secret scan and the hook
  installer work from the subfolder. On the PC: clone this repo to `C:\Dev\cassidys`, run `pnpm install` in `pos\`
  (it points git at `pos/scripts/hooks`), then use `C:\Dev\cassidys\pos` in place of `C:\Dev\cassidys-pos`.
- Online ordering (Dec 2): the POS's wave-21 branch (storefront in the website's look, Replit deploy kit) is merged
  into `pos/`; its database question is Q-145. The website is in `site/`. Not deployed: Michael chooses the ordering
  service's database (Q-145), then follows `pos/docs/runbooks/online-ordering-deploy.md`.
- Waiting on Michael: archive cassidys-pos and cassidyspizzasite once the PC works from here.

## Next
- Old unmerged branch kept in the archived phone-ordering repo: claude/clever-einstein-ya6red (3 commits, Nov 23).

## Blocked
