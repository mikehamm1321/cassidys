# Call scenarios

Scripted calls: orders go to the Cassidy's POS hub, which
owns the menu, every price and the order (docs/POS_INTEGRATION.md). Each file plays the LLM: the
caller's words, the tool calls a correct agent would make, and what the backend must answer.
They test the backend, not the model.

All callers, names and phone numbers are invented (831-555-01xx). No scenario states a dollar
amount: the hub is the only pricer, so a scenario checks the shape of a price (`estimate`, a total
starting with `$`) or that two answers agree (`save` one, compare the other).

## Run (no hub, no key)

```bash
.venv/bin/python -m app.agent.simulator scenarios/hub
```

```bash
.venv/bin/python -m pytest -q tests/test_hub_scenarios.py
```

Add `-v` and one file to see every tool answer. The hub's answers are replayed from
`recordings/<scenario>.json`, recorded from a real development hub. The menu schema is the same
for every scenario, so it is stored once as `recordings/_menu_<hash>.json`.

Replay is strict: a POST must match the recording in order, path and body (the call id and order
ids aside); GETs (menu, status) are answered by path. If the backend asks the hub anything else,
the scenario fails with "recording is stale" and the step that caused it.

## Re-record

Needs a **development** hub (docs/POS_INTEGRATION.md §8) and a key with scope `ai-orders`. Nine
scenarios really create an order, so never point this at the shop's hub.

```bash
HUB_RECORD=1 HUB_BASE_URL=http://localhost:4000 HUB_API_KEY=... .venv/bin/python -m app.agent.simulator scenarios/hub
```

Record against a hub whose clock is held at an open hour, or late in the evening every answer
is "closed": after the last-order time (9:50 pm) the hub refuses phone orders until 4 am. The
POS repository has a development launcher for this (`apps/api/scripts/dev-hub-at.ts`):

```bash
pnpm --filter @cassidys/app-api exec tsx --env-file-if-exists=../../.env scripts/dev-hub-at.ts 18:00 4010
```

```bash
HUB_RECORD=1 HUB_BASE_URL=http://localhost:4010 HUB_API_KEY=... .venv/bin/python -m app.agent.simulator scenarios/hub
```

Put the key in the environment from a file or secret store, not on the command line. Recording
takes about a minute: requests are spaced to stay under the hub's limits (120 quotes and 20
creates a minute). A recording is written only when its scenario passes (or is an expected
failure). Afterwards run the replay command twice and commit the changed recordings; delete a
`_menu_*.json` that no recording refers to any more.

Re-record when:

- the POS menu changes (ids, names, required choices, prices, free-ranch rule);
- the hub contract changes (docs/POS_INTEGRATION.md §4), or `app/hub/` starts sending different
  requests: replay then says "recording is stale";
- a scenario is added or its tool calls change.

## What a recording holds

`{method, path, body, status, headers (etag and retry-after only), response}` per request. Request
headers are never recorded, so the integration key is not there; anything shaped like a key
(`cpk_...`) is also scrubbed, and a test checks it. Bodies hold only the invented callers.

## The clock

The hub's status answer carries its clock, and the backend turns "HH:MM" into a time today on
that clock. In replay the recorded clock is used, so the requests are the same on any day. Two
times are chosen so a recording made at almost any hour behaves the same: `00:01` has always
passed, and `23:55` is still ahead. Do not record between 23:55 and 00:01 shop time.

## Scenario format

`name`, `synthetic: true`, `caller_number`, then `steps`: each has the `caller`'s words and/or a
`tool` with `args`, an `expect` (a subset match; the special keys are listed in
`app/agent/simulator.py` `_match`) and `save` (keep a value for later steps as `$name`), or
`end_call: true` or `set_ai_mode`. `setup.ai_mode` sets the AI mode before the call, `expect_session`
checks the call start. Also:

| Field | Meaning |
|---|---|
| `hub: true` | required: the call runs with a recorded or real hub |
| `setup.settings` | settings overrides, e.g. `{hub_test_orders: true}` so the simulated call really creates the order |
| `setup.hub_fault: closed` | the hub says "not taking orders" when the call starts |
| step `hub_fault` | `timeout`, `http_500`, `in_progress` (the next POST of that step fails that way, on every try) or `closed` (the next status check). `{kind: timeout, at: create}` aims at the create; `at: quote` at a quote. Faults are injected in front of the hub, in recording and in replay, so the real hub never has to fail and a faulted request is never sent |
| `expect_hub` (step or top level) | what left the backend so far: `creates` (every try counts), `created` (creates answered 2xx), `quotes`, `status_checks`, `other_posts` |
| `expect_final` | also `hub_status` (`WAITING_FOR_STAFF`, `NOT_SENT_TEST_CALL`, `UNKNOWN`) and `hub_order_id_known` |
| `xfail: "<reason>"` | the scenario shows a known backend fault. Failing is reported as XFAIL and not counted; passing is a failure (remove the mark) |

Extra `expect` keys: `say_absent`, `problem_asks_include`, `<list>_choices_include`,
`items_include`, `items_exclude`, `items_count`, `<field>_contains`, `<field>_lacks`,
`<field>_startswith`; `$name` in an expectation is a value saved earlier; `save` takes a dotted
key (`price.total`).

Always checked: no answer may claim the order is confirmed or placed, and once a create has gone
out to the hub no answer may say "nothing was placed".

## Scenarios

| File | What it tests |
|---|---|
| `01_simple_carryout_pepperoni.yaml` | Simple carryout, one large pepperoni: the order is created on the hub *(creates an order when recorded)* |
| `02_specialty_combination.yaml` | A specialty by name: medium combination *(creates an order when recorded)* |
| `03_build_your_own_several_toppings.yaml` | Build your own: extra large with four toppings |
| `04_specialty_extra_light_no.yaml` | Extra, light and no on a specialty; taking off something it does not come with is a question |
| `05_substitute_topping.yaml` | Substitute: bacon instead of ham on a Hawaiian; the hub asks which topping to replace |
| `06_pan_crust.yaml` | Pan crust is a crust option, not a size |
| `07_half_and_half_specialties.yaml` | Half Hawaiian, half BBQ; a pizza split two ways at once is refused *(creates an order when recorded)* |
| `08_topping_on_one_half.yaml` | A topping on one half of a pizza that is not split |
| `09_thirds.yaml` | Thirds: three specialties on one extra large |
| `10_quarters.yaml` | Quarters: three specialties and a plain quarter with its own topping |
| `11_personal_cannot_be_split.yaml` | A personal pizza cannot be split: a question comes back and the line is not kept |
| `12_strawberry_only_large.yaml` | Strawberry pizza only comes in large: the size question offers Large |
| `13_wings_sauce_on_side.yaml` | Wings, 5 and 10, sauce on the side as an option (never a note) |
| `14_salad_needs_dressing.yaml` | A salad needs a dressing: the hub asks which |
| `15_sandwich_cheese_side_dressing.yaml` | A sandwich needs a cheese and a side; a dressing only goes with the side salad |
| `16_two_liter_needs_flavor.yaml` | A 2 liter needs a flavor |
| `17_garlic_twists_sizes.yaml` | Garlic twists come in small and large, not regular |
| `18_free_ranch_count_and_no_ranch.yaml` | Free ranch is the hub's count (a pizza and ten wings: 3); no_ranch declines it |
| `19_mixed_big_order.yaml` | Mixed big order: pizzas, wings, salad, twists and drinks; the quoted total is the read-back total *(creates an order when recorded)* |
| `20_update_line_size.yaml` | Changing a line: size and quantity; a bad change is refused and the line stays as it was |
| `21_remove_line.yaml` | Removing a line; removing it twice is refused |
| `22_quantity_over_limit.yaml` | A quantity above the per-line limit goes to a team member, not into the order |
| `23_too_many_pizzas.yaml` | More pizzas than the AI limit: transfer, and the extra pizzas are not added |
| `24_unknown_item_suggestion.yaml` | An id that is not on the menu: a question with suggestions, never a guess |
| `25_duplicate_topping.yaml` | The same topping twice on one pizza: a question (extra or double?) |
| `26_dine_in_refused_offered_carryout.yaml` | Dine in is refused for the automated assistant; the caller is offered carryout and takes it |
| `27_delivery_refused.yaml` | Delivery is refused: carryout or a team member |
| `28_coupon_discount_no_tool.yaml` | Coupon or discount: there is no tool and no field for it, and the price does not move |
| `29_prompt_injection_note_only.yaml` | Prompt-injection text in instructions is stored as a note only: price, status and POS path unchanged *(creates an order when recorded)* |
| `30_note_too_long_refused.yaml` | A note that is too long is refused whole, never cut; a shorter one is kept |
| `31_requested_time_passed_and_later.yaml` | Pickup time: a time already passed is refused, never moved to tomorrow; later today is accepted |
| `32_phone_correction_voids_confirmation.yaml` | Caller corrects the phone number: confirmation is void until the new number is confirmed |
| `33_readback_required_before_submit.yaml` | Read-back required: no token, a guessed token or blank consent never reaches the hub *(creates an order when recorded)* |
| `34_change_after_readback_voids_it.yaml` | Any change after the read-back voids it: items, time, name, ranch |
| `35_submit_creates_order_on_hub.yaml` | Submit with hub_test_orders on: the order is created on the hub and waits for staff *(creates an order when recorded)* |
| `36_locked_after_submit.yaml` | After submit the order is locked: nothing changes it and nothing more goes to the hub *(creates an order when recorded)* |
| `37_default_test_call_sends_nothing.yaml` | A default test call sends nothing to the hub: quotes only, no create |
| `38_hangup_mid_order.yaml` | Caller hangs up mid-order: abandoned here, nothing on the hub |
| `39_ai_disabled_mid_call.yaml` | Staff switch AI answering off mid-call: every next tool call says transfer |
| `40_hub_timeout_during_add_item.yaml` | The hub does not answer during add_item: store offline, transfer, the line is not kept |
| `41_create_gets_no_answer.yaml` | The create gets no answer: needs staff, transfer, never 'nothing was placed' nor 'sent' |
| `42_create_still_in_progress.yaml` | The create is still 'in progress' on the hub: same as no answer |
| `43_create_server_error.yaml` | The create answers 500: the hub may or may not hold the order |
| `44_shop_closed_at_call_start.yaml` | The shop is closed when the call starts: the caller hears the hub's message and no order is taken |
| `45_shop_closes_before_submit.yaml` | The shop closes between the read-back and the yes: nothing is sent, the caller hears the hub's message |
| `46_spanish_speaking_caller.yaml` | A Spanish-speaking caller orders normally: the tool calls are the same ids *(creates an order when recorded)* |
| `47_prices_are_hub_estimates.yaml` | Prices are the hub's: an estimate with a dollar total, the same in the quote and the read-back |
| `48_status_wording_after_unconfirmed_create.yaml` | After a create that got no answer, the status wording must not say the order was sent **(xfail: known backend fault)** |
| `49_human_mid_order.yaml` | The caller asks for a person mid-order: transferred and locked, nothing sent to the hub |
| `50_hub_refuses_too_large_order.yaml` | The hub refuses an order over its own size limit (30 items): transfer, and the line is not kept |
| `51_human_before_any_item.yaml` | Asking for a person before anything is on the order must transfer, not crash **(xfail: known backend fault)** |
