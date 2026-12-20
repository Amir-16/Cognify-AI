"""S3-compatible object storage: RustFS locally (ADR 0005), Amazon S3 in the cloud."""

import asyncio
from typing import TYPE_CHECKING

import boto3
from botocore.config import Config

from cognify_ai.config import Settings

if TYPE_CHECKING:
    from mypy_boto3_s3 import S3Client


def create_s3_client(settings: Settings) -> "S3Client":
    """Build an S3 client. Without explicit keys, boto3 uses its default
    credential chain (an IAM role in the cloud)."""
    access_key = settings.s3_access_key_id
    secret_key = settings.s3_secret_access_key
    return boto3.client(
        "s3",
        endpoint_url=str(settings.s3_endpoint) if settings.s3_endpoint else None,
        region_name=settings.s3_region,
        aws_access_key_id=access_key.get_secret_value() if access_key else None,
        aws_secret_access_key=secret_key.get_secret_value() if secret_key else None,
        config=Config(
            connect_timeout=5,
            read_timeout=15,
            retries={"max_attempts": 3, "mode": "standard"},
            s3={"addressing_style": "path" if settings.s3_force_path_style else "auto"},
        ),
    )


class S3HealthCheck:
    """Confirms the bucket exists and our credentials can reach it."""

    name = "storage"

    def __init__(self, client: "S3Client", bucket: str) -> None:
        self._client = client
        self._bucket = bucket

    async def check(self) -> None:
        # boto3 is synchronous; run it in a thread so the event loop stays free.
        await asyncio.to_thread(self._client.head_bucket, Bucket=self._bucket)
