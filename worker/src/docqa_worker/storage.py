"""Read uploaded files from S3 (SeaweedFS locally)."""

from __future__ import annotations

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

from .config import Settings
from .errors import PermanentError


class FileStorage:
    def __init__(self, settings: Settings) -> None:
        self._bucket = settings.s3_bucket
        self._max_bytes = settings.max_upload_bytes
        self._client = boto3.client(
            "s3",
            endpoint_url=settings.s3_endpoint,
            region_name=settings.s3_region,
            aws_access_key_id=settings.s3_access_key,
            aws_secret_access_key=settings.s3_secret_key.get_secret_value(),
            config=Config(
                s3={"addressing_style": "path"},  # same reason as the API: local S3 needs it
                retries={"max_attempts": 3, "mode": "standard"},
                # Newer boto3 adds checksums to every request by default. Many
                # S3-compatible servers (SeaweedFS included) don't handle them
                # all, so only use them where the S3 API requires it.
                request_checksum_calculation="when_required",
                response_checksum_validation="when_required",
            ),
        )

    def download(self, key: str) -> bytes:
        try:
            response = self._client.get_object(Bucket=self._bucket, Key=key)
        except ClientError as err:
            if err.response.get("Error", {}).get("Code") in ("NoSuchKey", "404"):
                raise PermanentError("The uploaded file is missing from storage.") from err
            raise  # anything else may be temporary: let the job retry

        # The API already checked the size, but never trust one check alone.
        if response["ContentLength"] > self._max_bytes:
            raise PermanentError("The file is larger than the upload limit.")
        return response["Body"].read()
