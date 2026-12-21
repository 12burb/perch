---
"@perch/api": patch
---

The database panel's read-only check no longer takes a comment marker inside a quoted string for a
comment, which let `select '/*'; drop table birds; select '*/'` through as a read, and it refuses
`select … into`, which creates a table.
