# Contained RLM model egress

A host may configure one `modelEgress` policy on its contained port. The policy names a single
canonical chat-completions destination, model, input/output prices and limits for billable input,
output, request count, request bytes, cumulative request bytes and response bytes. The execution
profile includes the whole policy. SEA-Forge must authorize that exact profile before the host
starts any sandbox. The admitted Assignment's frozen route and prices must match it, and the
Assignment must have a cost reservation, an output bound at least as large as the policy's,
and a context bound covering the policy's maximum input plus maximum output.
Missing or invalid policy, credentials, ledger, authority, lease or socketpair refuses the launch.

`maxInputTokens` is an operator-attested hard upper bound on all billable input for the approved
model, including provider framing. The host reserves that entire bound for each request, plus the
requested maximum output tokens. The additional serialized-byte check is not proof of a tokenizer
or provider's billing rules. Configure this path only when the selected provider actually enforces
the declared input and output maxima. HTTPS is required except for explicit numeric loopback
fixtures; redirects and inherited HTTP proxy settings are not used. The host obtains credentials
from its secret store and never passes them to the child. The policy destination is recorded in the
profile and billing evidence, so it must not contain credentials or other secret material.

The host attaches one end of a CLOEXEC Unix socketpair before starting bubblewrap. The child gets
the other end as the integer named by `SEA_EGRESS_FD` (currently 5). No pathname socket is mounted;
the configured `host-socket:` string is a logical slot selector and is never opened. Every profile
loads the socket-family seccomp filter. This implementation uses Linux libc's `socketpair` through
Bun's built-in FFI. It requires a loadable `libc.so.6` (normally glibc); musl-only systems without
that library are not supported by this path. An unavailable syscall or library refuses the launch.

The child sends one UTF-8 JSON object per line:

```json
{"id":"request-1","messages":[{"role":"user","content":"example"}],"max_tokens":128}
```

`id` is a nonempty correlation string of at most 128 characters. `messages` contains only
`role` (`system`, `user`, or `assistant`) and string `content`. `max_tokens` must be positive and
within the policy. Unknown request or message fields are refused. The host chooses the model and
sets `stream` to false. A successful response is one JSON line of the form
`{"id":"request-1","result":{...}}`. A malformed, unbounded, exhausted or failed request closes
the connection; it never switches to another route. Providers are responsible for framing their
writes and correlating replies. Existing externally supplied RLM providers must implement this
protocol (`egressProtocol: "host-fd-v1"` in provider registration); unversioned or incompatible
host-mediated providers are refused before launch, and the Workbench does not automatically adapt
their child executables.

Before forwarding, the billing ledger atomically checks and records both the invocation's and its
root Assignment attempt's cumulative request count, bytes and conservative spend. The host derives
the root from the trusted Assignment parent chain, checks each parent attempt and conversation, and
refuses incomplete or inconsistent lineage. The root cost ceiling comes from the root Assignment's
frozen budget. The first committed reservation pins its request and byte limits from the approved
policy in the same ledger CAS; later reservations must match those limits. No charge occurs before
that reservation. Existing egress records without a root binding fail closed; ordinary legacy
billing records remain readable. The entry records the destination, body digest,
byte count, profile digest and committed SEA decision reference, but not the body or credential.
A received response is settled at the full conservative amount before it is returned. Failed or
interrupted dispatches remain reserved; ordinary model invocation evidence cannot settle them.
This deliberately keeps uncertain spend unavailable until a separate evidence-based reconciliation
can establish the outcome. The current path does not reclaim that uncertainty automatically.
