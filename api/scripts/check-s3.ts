/**
 * Checks the S3 setup step by step and prints exactly what S3 answers.
 *
 *   npm run check:s3                          (the dev bucket)
 *   S3_BUCKET=docqa-test npm run check:s3     (the test bucket)
 */
import { PutObjectCommand, S3ServiceException } from '@aws-sdk/client-s3';
import { config } from '../src/config/env.js';
import { createUploadUrl, deleteObject, ensureBucket, getObjectSize, s3 } from '../src/storage/s3.js';

const key = `check-s3/${Date.now()}.txt`;
const body = 'hello from check-s3';
let failures = 0;

function describe(err: unknown): string {
  if (err instanceof S3ServiceException) {
    return `HTTP ${err.$metadata.httpStatusCode} ${err.name}: ${err.message}`;
  }
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

async function step(name: string, run: () => Promise<string>) {
  try {
    console.log(`OK    ${name}: ${await run()}`);
  } catch (err) {
    failures += 1;
    console.log(`FAIL  ${name}: ${describe(err)}`);
  }
}

console.log(`S3 endpoint ${config.storage.endpoint}, bucket ${config.storage.bucket}\n`);

await step('1. Bucket exists or was created', async () => {
  await ensureBucket();
  return 'yes';
});

await step('2. Upload with the SDK (signature in headers)', async () => {
  await s3.send(new PutObjectCommand({ Bucket: config.storage.bucket, Key: key, Body: body, ContentType: 'text/plain' }));
  return `stored ${await getObjectSize(key)} bytes`;
});

await step('3. Upload with a pre-signed URL (signature in the URL)', async () => {
  const url = await createUploadUrl(`${key}.presigned`, 'text/plain');
  const params = [...new URL(url).searchParams.keys()].join(', ');
  const res = await fetch(url, { method: 'PUT', headers: { 'Content-Type': 'text/plain' }, body });
  if (!res.ok) throw new Error(`HTTP ${res.status}\n      URL params: ${params}\n      S3 said: ${await res.text()}`);
  return `stored ${await getObjectSize(`${key}.presigned`)} bytes`;
});

await step('4. Clean up', async () => {
  await deleteObject(key);
  await deleteObject(`${key}.presigned`);
  return 'removed the test files';
});

console.log(failures ? `\n${failures} step(s) failed. Paste this output to get help.` : '\nS3 works.');
process.exit(failures ? 1 : 0);
