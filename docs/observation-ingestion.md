# Device observations in the personal graph

Edge advertises `observationVersion: 1` to the PC when the active personal service supports it. The existing working-memory envelope, destination binding, ingest lookup and evidence locators stay in use. Only a homogeneous batch of `kind: "observation"` records enters the observation writer. Older revision batches still use the original journal path.

## What runs where

1. PC selects original content with the built-in Edge model. It keeps captures and immutable pending deliveries. It can still extract and check claims from long or fragmented observations.
2. OV searches for each claim using its own ranker and available query embeddings. It reads current bodies and a bounded sample of previous sources. Manual and non-private facets are ineligible for automatic replacement. An incomplete body is never offered for replacement.
3. With no candidates, the writer groups related observations. With existing candidates, every input has a required decision keyed by its reference. OV resolves local references, builds private nodes and facet patches, and appends source IDs. A malformed plan gets one structural repair before any mutation.
4. A single edit checks the revision read before model work. A conflict requires a new plan. A completed receipt identifies the node and facet for each input, or an explicit skip. Failed partial legacy writes must not be replayed automatically.
5. Private owner search at level 2 includes selected whole quotations on automatic private facets with one or more sources. The last six source links per facet are considered. The preview distinguishes historical evidence from the current body and is subject to the original search budget. Raw backing blocks for paraphrases, shared and public searches, the separate recipient perspective and lower detail levels do not gain these quotations.

The normal model bridge uses the configured LocalSmallRunner policy. A custom provider or unavailable built-in model can change the inference route. Device-only experiments must pin the built-in model and record the actual provider. No separate production model endpoint or graph schema is required.

## Compatibility and verification

Deploy the personal service, Edge bridge and PC in that order to enable the new path. A capability outage pauses processing. Keep the original profile and destination available while draining in-flight data. On downgrade, a frozen observation batch waits for a compatible writer, subject to raw capture expiry. There is no bulk import or deletion of the old PC database.

Run `npm run test:service` with the repository's Python runtime. Check cold ingestion, repeated delivery, missing source references, a stale revision, private search after an incomplete summary, and preservation of older evidence. For end-to-end checks also compare same-object updates with independent objects sharing names. A successful receipt proves that a transaction finished. It does not establish semantic correctness.
