# ADR-0009: Outbox port inversion + AdminModule keep decision

**Status:** Accepted  
**Date:** 2026-07-20  
**Phase:** Mega quality Phase 10

## Context

`lint:circular` reported 12 cycles centered on `OutboxModule` importing Analytics/Auth/Mail/Finance/Notifications/Webhooks, plus `BookingsModule` ↔ `ClientsModule`. `AdminModule` remains an empty placeholder not imported by `AppModule`.

## Decision

### Outbox consumers

1. `OutboxModule` must **not** import feature modules.
2. Feature modules continue to `provide`/`export` `OUTBOX_*_CONSUMER` port tokens (existing pattern).
3. `OutboxEventProcessor` resolves consumers via `ModuleRef.get(token, { strict: false })` at dispatch time, with inbox-only fallback when a consumer is absent.
4. `ClientsModule` registers `Booking` + `BookingRepository` locally instead of importing `BookingsModule`, breaking the bidirectional Nest import cycle.

### AdminModule / key rotation

**Keep** empty `AdminModule` (not wired into `AppModule`) as a reserved boundary. Do **not** invent a product key-rotation API until `backend/docs/security/key-rotation.md` becomes an implementation requirement with JWT multi-key overlap design. Delete only if the reserved boundary is explicitly retired.

### CI ratchet

- `lint:circular` is part of backend `validate` once green (zero cycles).
- `check:openapi-checksum` verifies required path/method pairs on the committed OpenAPI artifact (no Nest boot in validate).
- `knip:money` remains advisory (`|| true`) until unused-export noise on money modules is triage-clean.

## Consequences

- Webhook/finance outbox consumers stay registered in their feature modules; Phase 4 webhook controllers are untouched.
- New outbox categories add a port token + feature provider; they must not reintroduce Outbox→feature imports.
