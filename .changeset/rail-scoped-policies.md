---
"@adasouls/policy-engine": minor
---

A policy can be scoped to a payment rail with `scope.rail`, for example "up to 20 USD per payment on Stripe" beside a general limit of 100. A rail's policy applies only to actions on that rail and on top of the policies without one, so it can tighten and never loosen. `dailySpendSoFarByRail` gives the day's spend per rail for a rail's `dailySpend`. Once one of an agent's policies names a rail, an action that does not state its `paymentRail` is denied.
