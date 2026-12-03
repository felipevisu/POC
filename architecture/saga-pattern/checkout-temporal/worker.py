import asyncio
import os
from concurrent.futures import ThreadPoolExecutor

from temporalio.client import Client
from temporalio.worker import Worker

from activities import ALL
from workflow import CheckoutWorkflow


async def main():
    # if Temporal is not up yet this raises and compose restarts the container (restart: on-failure)
    client = await Client.connect(os.environ["TEMPORAL_ADDRESS"])
    with ThreadPoolExecutor(max_workers=20) as pool:  # activities are sync: run in threads
        await Worker(client, task_queue="checkout", workflows=[CheckoutWorkflow], activities=ALL,
                     activity_executor=pool).run()


asyncio.run(main())
