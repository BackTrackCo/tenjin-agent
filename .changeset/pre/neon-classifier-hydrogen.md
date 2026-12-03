---
'tenjin-cli': patch
---

In auto mode, a Neon worker's own classifier requests go to Gemini 4 Hydrogen, a cheaper model of the same provider and payment channel, where the Tenjin router lists it. The worker's turns stay on Gemini 4 Neon, and a request falls back to Gemini 4 Neon where the row is missing or its channel differs.
