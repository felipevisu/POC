import asyncio
import os

from temporalio.client import Client
from temporalio.worker import Worker

from activities import ALL
from workflow import LoanWorkflow


async def main():
    # if Temporal is not up yet this raises and compose restarts the container (restart: on-failure)
    client = await Client.connect(os.environ["TEMPORAL_ADDRESS"])
    await Worker(client, task_queue="loans", workflows=[LoanWorkflow], activities=ALL).run()


if __name__ == "__main__":
    asyncio.run(main())
