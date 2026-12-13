import { api } from '../api/client';
import type { DocumentItem } from '../api/types';

interface StartUpload {
  document: DocumentItem;
  upload: { method: 'PUT'; url: string; headers: Record<string, string> };
}

/**
 * The three steps of an upload:
 * 1. ask the API for a pre-signed URL,
 * 2. send the file straight to S3 (never through the API),
 * 3. tell the API it's done, so it queues the file for the worker.
 */
export async function uploadDocument(
  workspaceId: string,
  file: File,
  onProgress: (fraction: number) => void,
): Promise<DocumentItem> {
  const started = await api<StartUpload>(`/workspaces/${workspaceId}/documents`, {
    method: 'POST',
    json: { fileName: file.name, sizeBytes: file.size },
  });

  try {
    await putWithProgress(started.upload.url, started.upload.headers, file, onProgress);
  } catch (err) {
    // The file never reached storage. Remove the half-made document, or it
    // would sit in the list as "uploading" for ever.
    await api(`/workspaces/${workspaceId}/documents/${started.document.id}`, { method: 'DELETE' }).catch(() => {});
    throw err;
  }

  const done = await api<{ document: DocumentItem }>(
    `/workspaces/${workspaceId}/documents/${started.document.id}/complete`,
    { method: 'POST' },
  );
  return done.document;
}

/** fetch() can't report upload progress yet, so this one step uses XMLHttpRequest. */
function putWithProgress(url: string, headers: Record<string, string>, file: File, onProgress: (f: number) => void) {
  return new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(event.loaded / event.total);
    };
    xhr.onload = () =>
      xhr.status >= 200 && xhr.status < 300
        ? resolve()
        : reject(new Error(`The file storage refused the upload (HTTP ${xhr.status}).`));
    // The browser hides the reason for a network error. The usual causes:
    // the storage isn't running, or it doesn't allow uploads from this site (CORS).
    xhr.onerror = () =>
      reject(new Error("Couldn't send the file to storage. Check that SeaweedFS is running and allows uploads from this site."));
    xhr.send(file);
  });
}
