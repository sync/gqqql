---
"@gqqql/execution": patch
"@gqqql/values": patch
---

Add the `ownedArguments` integration option, which gives every resolver call its own argument record, literal lists, input objects and custom scalars. Add the `sourceCleanup` option, which receives the close of a subscription source that opened after an abort
