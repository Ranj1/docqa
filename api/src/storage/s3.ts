import {
  CreateBucketCommand,
  DeleteObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutBucketCorsCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { config } from '../config/env.js';

/**
 * The S3 client. Locally it talks to SeaweedFS; in production, to AWS S3.
 * Only the endpoint and keys change, not the code.
 */
const makeClient = (endpoint: string) =>
  new S3Client({
    endpoint,
    region: config.storage.region,
    credentials: {
      accessKeyId: config.storage.accessKeyId,
      secretAccessKey: config.storage.secretAccessKey,
    },
    // "http://host/bucket/key" instead of "http://bucket.host/key".
    // Local S3 servers need this, because "bucket.localhost" doesn't resolve.
    forcePathStyle: true,
    // Since early 2025 the SDK adds a CRC32 checksum to every request by default.
    // For a pre-signed upload URL that checksum is calculated on an EMPTY body
    // (the SDK never sees the file), so S3 rejects the real upload as corrupt.
    // Only add checksums where the S3 API requires them.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });

/** For the API's own calls: check a file, delete it, list them. */
export const s3 = makeClient(config.storage.endpoint);

/**
 * For upload links. The signature covers the address, so a link must be
 * signed for the address the BROWSER will use. In Docker the API calls the
 * store "seaweedfs:8333", a name only other containers know, while the
 * browser reaches it as "localhost:8333".
 */
const linkSigner = config.storage.publicEndpoint ? makeClient(config.storage.publicEndpoint) : s3;

const bucket = config.storage.bucket;

/**
 * A pre-signed URL lets the browser upload the file straight to S3.
 * The URL carries a signature that allows exactly one thing: a PUT of this
 * key, with this Content-Type, until it expires. The API never sees the bytes.
 */
export async function createUploadUrl(key: string, contentType: string): Promise<string> {
  const command = new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: contentType });
  return getSignedUrl(linkSigner, command, { expiresIn: config.storage.uploadUrlTtlSeconds });
}

/** Size of a stored object, or null if it doesn't exist. */
export async function getObjectSize(key: string): Promise<number | null> {
  try {
    const head = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return head.ContentLength ?? 0;
  } catch (err) {
    if (err instanceof S3ServiceException && err.$metadata.httpStatusCode === 404) return null;
    throw err;
  }
}

export async function deleteObject(key: string): Promise<void> {
  // S3 deletes are idempotent: deleting a missing key is not an error.
  await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
}

export interface StoredObject {
  key: string;
  lastModified: Date;
}

/**
 * One page (up to 1,000) of the objects under a prefix. Pass the returned
 * token to get the next page; no token back means this was the last page.
 */
export async function listObjects(
  prefix: string,
  continuationToken?: string,
): Promise<{ objects: StoredObject[]; nextToken?: string }> {
  const page = await s3.send(
    new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: continuationToken }),
  );
  return {
    objects: (page.Contents ?? []).flatMap((o) =>
      o.Key ? [{ key: o.Key, lastModified: o.LastModified ?? new Date(0) }] : [],
    ),
    nextToken: page.IsTruncated ? page.NextContinuationToken : undefined,
  };
}

/**
 * Creates the bucket if it doesn't exist, and lets the web app upload to it.
 * Used in development, tests and the local Docker stack (S3_CREATE_BUCKET);
 * in production the bucket and its CORS rule are created once with
 * infrastructure tools.
 */
export async function ensureBucket(): Promise<void> {
  try {
    await s3.send(new HeadBucketCommand({ Bucket: bucket }));
  } catch (err) {
    if (!(err instanceof S3ServiceException && err.$metadata.httpStatusCode === 404)) throw err;
    await s3.send(new CreateBucketCommand({ Bucket: bucket }));
  }
  await allowBrowserUploads();
}

/**
 * The browser sends the file straight to the bucket, which is a different
 * site (localhost:8333) from the web app (localhost:5173, or localhost:8080
 * in the Docker stack: WEB_ORIGIN can list several). Before the PUT,
 * the browser asks the bucket "may this site upload here?" (a CORS preflight).
 * Without this rule the answer is no, the browser blocks the upload, and the
 * document stays "uploading". Real S3 needs the same rule.
 */
async function allowBrowserUploads(): Promise<void> {
  await s3.send(
    new PutBucketCorsCommand({
      Bucket: bucket,
      CORSConfiguration: {
        CORSRules: [
          {
            AllowedOrigins: [...config.storage.webOrigins],
            AllowedMethods: ['PUT'],
            AllowedHeaders: ['*'],
            ExposeHeaders: ['ETag'],
            MaxAgeSeconds: 3000,
          },
        ],
      },
    }),
  );
}
