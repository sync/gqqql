---
"@gqqql/execution": patch
---

Fail a selection set when a variable gives `@skip` or `@include` a null condition. A null `@skip` condition used to run the field and a null `@include` condition used to drop it
