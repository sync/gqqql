---
"@gqqql/execution": minor
"@gqqql/values": patch
---

Keep a failed `@defer` fragment or `@stream` from completing its siblings without their data. Run each field that fragments share once, and deliver it no later than the first fragment selecting it that succeeds. A deferred fragment around a list calls batch resolvers and loaders once for all rows. The overlapping fragments of an object arrive with their parent when there are 64 or more of them or when `maxPending` has no room for all of them
