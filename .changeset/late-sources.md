---
"@gqqql/execution": minor
"@gqqql/graphql-js": patch
"@gqqql/runtime": patch
---

Close a list source that opens after an abort. Make `return()` on incremental and subscription streams wait for cleanup and report its failure. Settle an opening subscription on abort, and give a subscription's setup errors the path of its field
