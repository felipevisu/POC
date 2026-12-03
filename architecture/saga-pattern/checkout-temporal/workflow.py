"""Checkout saga as a Temporal workflow."""
from datetime import timedelta

from temporalio import workflow
from temporalio.common import RetryPolicy
from temporalio.exceptions import ActivityError

with workflow.unsafe.imports_passed_through():
    from activities import (Order, approve_order, cancel_order, charge_payment, create_order, notify_customer,
                            refund_payment, release_stock, reserve_stock)

# a step: up to 3 attempts, 1s then 2s apart (the server waits at least ~1s between attempts anyway)
STEP = dict(start_to_close_timeout=timedelta(seconds=15),
            retry_policy=RetryPolicy(initial_interval=timedelta(seconds=1), backoff_coefficient=2, maximum_attempts=3))
# a compensation, or a step past the point of no return: retry until it succeeds
MUST_FINISH = dict(start_to_close_timeout=timedelta(seconds=15),
                   retry_policy=RetryPolicy(initial_interval=timedelta(seconds=1), maximum_attempts=0))


@workflow.defn
class CheckoutWorkflow:
    @workflow.run
    async def run(self, order: Order) -> str:
        compensations = []

        try:
            # Step 1: create the order (PENDING)
            created = await workflow.execute_activity(create_order, order, **STEP)
            order.id = created["detail"]["id"]

            # Register compensation for Step 1 now that the order exists
            compensations.append(cancel_order)

            # Register compensation for Step 2 BEFORE execution
            compensations.append(release_stock)
            # Step 2: reserve stock
            await workflow.execute_activity(reserve_stock, order, **STEP)

            # Register compensation for Step 3 BEFORE execution
            compensations.append(refund_payment)
            # Step 3: charge the payment
            await workflow.execute_activity(charge_payment, order, **STEP)

        except ActivityError:
            # On error, run compensations in reverse order
            for compensation in reversed(compensations):
                await workflow.execute_activity(compensation, order, **MUST_FINISH)
            return "COMPENSATED" if compensations else "FAILED"

        # Step 4: approve the order. Stock is reserved and paid, so from here we only move forward.
        await workflow.execute_activity(approve_order, order, **MUST_FINISH)

        # Step 5: notify the customer. A failed notification is not worth refunding a paid order.
        try:
            await workflow.execute_activity(notify_customer, order, **STEP)
        except ActivityError:
            return "COMPLETED_WITH_WARNINGS"

        return "COMPLETED"
