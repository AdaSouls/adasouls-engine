---
"@adasouls/provider-adapters": minor
---

`compileRoles` turns an agent's pay rules into the Safe transactions that make the Zodiac Roles Modifier v2 enforce them: `transfer` only, to the listed payees, with a cap per transfer and an allowance per day (ADA-83). It only compiles, like `compileLimits`. `rolesTransfer` is the call the agent's signer sends to pay through its role.
