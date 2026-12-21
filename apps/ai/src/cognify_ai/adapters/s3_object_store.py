"""ObjectStore adapter on boto3. boto3 is blocking, so calls run in a thread."""

import asyncio
from typing import TYPE_CHECKING

from botocore.exceptions import BotoCoreError, ClientError

from cognify_ai.domain.errors import TransientIngestionError
from cognify_ai.ports.ingestion import ObjectNotFoundError

if TYPE_CHECKING:
    from mypy_boto3_s3 import S3Client
    from mypy_boto3_s3.type_defs import ObjectIdentifierTypeDef

_NOT_FOUND = {"404", "NoSuchKey", "NotFound"}


class S3ObjectStore:
    def __init__(self, client: "S3Client", bucket: str) -> None:
        self._client = client
        self._bucket = bucket

    async def get(self, key: str, *, max_bytes: int) -> bytes:
        return await asyncio.to_thread(self._get_sync, key, max_bytes)

    def _get_sync(self, key: str, max_bytes: int) -> bytes:
        try:
            response = self._client.get_object(Bucket=self._bucket, Key=key)
            length = response.get("ContentLength", 0)
            if length > max_bytes:
                # Refuse before reading: don't let a wrong-sized object exhaust memory.
                raise ObjectNotFoundError  # treated as unusable input by the caller
            body = response["Body"].read(max_bytes + 1)
        except ClientError as exc:
            if exc.response.get("Error", {}).get("Code") in _NOT_FOUND:
                raise ObjectNotFoundError from exc
            raise TransientIngestionError("STORAGE_UNAVAILABLE") from exc
        except BotoCoreError as exc:
            raise TransientIngestionError("STORAGE_UNAVAILABLE") from exc
        if len(body) > max_bytes:
            raise ObjectNotFoundError
        return bytes(body)

    async def delete_prefix(self, prefix: str) -> int:
        return await asyncio.to_thread(self._delete_prefix_sync, prefix)

    def _delete_prefix_sync(self, prefix: str) -> int:
        deleted = 0
        try:
            paginator = self._client.get_paginator("list_objects_v2")
            for page in paginator.paginate(Bucket=self._bucket, Prefix=prefix):
                keys: list[ObjectIdentifierTypeDef] = [
                    {"Key": obj["Key"]} for obj in page.get("Contents", [])
                ]
                if keys:
                    self._client.delete_objects(
                        Bucket=self._bucket, Delete={"Objects": keys, "Quiet": True}
                    )
                    deleted += len(keys)
        except (ClientError, BotoCoreError) as exc:
            raise TransientIngestionError("STORAGE_UNAVAILABLE") from exc
        return deleted
