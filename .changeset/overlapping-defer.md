---
"@gqqql/execution": minor
"@gqqql/values": patch
---

Defer fragments that select fields their parent or another fragment also selects. Each shared field runs once and arrives no later than the first fragment selecting it that succeeds. A failed fragment or stream no longer completes its siblings without their data. A fragment deferred in each list row that also selects a field of the row now runs once per row, as one without such a field already did, so its batch resolvers and loaders get one row per call. Defer around the list to keep them batched
