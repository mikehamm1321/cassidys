# @cassidys/service-hardware

Print spooler, cash drawer kick and device health on the hub

See `docs/BLUEPRINT.md` §7 for this module's role and dependency rules.

## Durable spooler (M4-T04a)

`PrintSpooler.runOnce()` claims one persisted job through `PrintJobStore`, encodes its
document and invokes an injected transport. The TCP sender uses the configured host
and port (normally 9100) with a five-second timeout. Only explicitly enabled printers
are eligible; this module configures no hardware automatically.

Claims serialize jobs per printer, retain queue order across backoff, and use attempt
ownership to reject stale completions. A known failure before any write retries after
1s, 2s, 4s… up to 60s (five attempts by default). Attention is reported after two
failures. Invalid documents fail before transport. Any potentially written or
unclassified failure becomes UNKNOWN; an expired 60-second send lease does too.
UNKNOWN jobs are not automatically replayed. Staff reconciliation/reprint is M4-T08.

SENT records transport completion, not proof of physical printing. A TCP printer
cannot promise exactly-once paper across an ambiguous disconnect. The local fake
printer test proves one complete delivery after a known pre-write outage and no
resend after restart; it does not claim that uncertain physical output is knowable.

Queue rows survive process restart. `onAttention` is an integration hook; visible
alerts and print-manager UI arrive in T08/T12. Windows RAW/status/entry point are T04b.
No drawer commands or payment paths are implemented here.
