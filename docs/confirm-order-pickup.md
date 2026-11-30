# Confirm pickup with the reviewed cash balance

The `CONFIRM_PICKUP` action accepts a stable request UUID, order ID, revision, and
explicit nonnegative Int32 cash amount. The server compares the amount against
the positive balance on the locked Confirmed or Paid order using successful
receipts and refunds. A positive amount records one cash receipt. Zero completes
an order with full payment or a credit and preserves its ledger. Completion,
any receipt, the audit event, and request idempotency commit together. Existing
`PICKUP` requests keep their Paid-only behavior for older clients.

Use the managed release to apply `migrations/confirm-order-pickup.sql` and grant
`EXECUTE` on `public.apply_native_order_pickup(uuid,integer,uuid,integer)` to the
configured Orders runtime before deploying Functions. The transaction context
table is private. Migration 021 grants read access to the two trigger owners when
they differ from the role that created the context table. Validate the callable in
development before releasing an iOS build that uses it, then promote the verified
backend before rolling out that iOS build in production.
