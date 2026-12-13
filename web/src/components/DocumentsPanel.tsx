import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import type { DocumentItem, Role } from '../api/types';
import { useAuth } from '../auth/AuthContext';
import { hasAtLeast } from '../lib/roles';
import { uploadDocument } from '../lib/upload';

const MOVING = new Set(['uploading', 'queued', 'processing', 'deleting']);
const ACCEPT = '.pdf,.docx,.txt,.md';

interface Upload {
  key: string;
  name: string;
  progress: number;
  error?: string;
}

function kindOf(fileName: string) {
  return (fileName.split('.').pop() ?? 'file').slice(0, 4).toUpperCase();
}

function sizeOf(bytes: number) {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function DocumentsPanel({ workspaceId, role }: { workspaceId: string; role: Role }) {
  const [documents, setDocuments] = useState<DocumentItem[] | null>(null);
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const { user } = useAuth();
  const canUpload = role !== 'viewer';
  // Members delete only their own files; admins and owners delete any.
  const canDelete = (doc: DocumentItem) => hasAtLeast(role, 'admin') || doc.uploadedBy === user?.id;

  const load = useCallback(async () => {
    try {
      const res = await api<{ documents: DocumentItem[] }>(`/workspaces/${workspaceId}/documents`);
      setDocuments(res.documents);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load documents.');
    }
  }, [workspaceId]);

  useEffect(() => {
    void load();
  }, [load]);

  // While anything is uploading or being processed, check again every 2 seconds.
  const busy = uploads.some((u) => !u.error) || (documents ?? []).some((d) => MOVING.has(d.status));
  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(() => void load(), 2000);
    return () => clearInterval(timer);
  }, [busy, load]);

  async function addFiles(files: FileList | null) {
    for (const file of Array.from(files ?? [])) {
      const key = `${file.name}-${crypto.randomUUID()}`;
      setUploads((list) => [...list, { key, name: file.name, progress: 0 }]);
      const update = (patch: Partial<Upload>) =>
        setUploads((list) => list.map((u) => (u.key === key ? { ...u, ...patch } : u)));
      try {
        await uploadDocument(workspaceId, file, (progress) => update({ progress }));
        setUploads((list) => list.filter((u) => u.key !== key));
        await load();
      } catch (err) {
        update({ error: err instanceof Error ? err.message : 'Upload failed.' });
        await load();
      }
    }
    if (fileInput.current) fileInput.current.value = '';
  }

  async function remove(id: string) {
    setConfirming(null);
    try {
      await api(`/workspaces/${workspaceId}/documents/${id}`, { method: 'DELETE' });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete the document.');
    }
  }

  return (
    <aside className="panel library" aria-label="Documents">
      <header className="panel__head">
        <h2>Library</h2>
        <span className="count">{documents?.length ?? '–'}</span>
      </header>

      {canUpload && (
        <>
          <input
            ref={fileInput}
            type="file"
            accept={ACCEPT}
            multiple
            hidden
            onChange={(e) => void addFiles(e.target.files)}
            data-testid="file-input"
          />
          <button className="dropzone" onClick={() => fileInput.current?.click()}>
            <span className="dropzone__plus">+</span>
            <span>
              Add documents
              <small>PDF, DOCX, TXT or MD · up to 50 MB</small>
            </span>
          </button>
        </>
      )}

      <ul className="doclist">
        {uploads.map((upload) => (
          <li key={upload.key} className="doc doc--uploading">
            <span className="doc__kind">{kindOf(upload.name)}</span>
            <div className="doc__body">
              <span className="doc__name">{upload.name}</span>
              {upload.error ? (
                <span className="doc__error">{upload.error}</span>
              ) : (
                <span className="meter" aria-label="Upload progress">
                  <span style={{ width: `${Math.round(upload.progress * 100)}%` }} />
                </span>
              )}
            </div>
          </li>
        ))}

        {documents?.map((doc) => (
          <li key={doc.id} className={`doc doc--${doc.status}`}>
            <span className="doc__kind">{kindOf(doc.fileName)}</span>
            <div className="doc__body">
              <span className="doc__name" title={doc.fileName}>
                {doc.fileName}
              </span>
              {doc.status === 'ready' && (
                <span className="doc__meta">
                  {doc.pageCount ? `${doc.pageCount} pp · ` : ''}
                  {doc.chunkCount} {doc.chunkCount === 1 ? 'chunk' : 'chunks'} · {sizeOf(doc.sizeBytes)}
                </span>
              )}
              {MOVING.has(doc.status) && (
                <span className="status">
                  <span className="status__dot" />
                  {doc.status === 'uploading' ? 'waiting for upload' : doc.status}
                  {doc.errorMessage && doc.status === 'queued' ? ` · ${doc.errorMessage}` : ''}
                </span>
              )}
              {doc.status === 'failed' && <span className="doc__error">{doc.errorMessage ?? 'Processing failed.'}</span>}
            </div>
            {canDelete(doc) &&
              (confirming === doc.id ? (
                <button className="doc__delete doc__delete--confirm" onClick={() => void remove(doc.id)}>
                  Delete?
                </button>
              ) : (
                <button className="doc__delete" onClick={() => setConfirming(doc.id)} aria-label={`Delete ${doc.fileName}`}>
                  ×
                </button>
              ))}
          </li>
        ))}
      </ul>

      {documents?.length === 0 && uploads.length === 0 && (
        <p className="empty">No documents yet. {canUpload ? 'Add one to start asking questions.' : 'Ask a member to add some.'}</p>
      )}
      {error && <p className="form-error">{error}</p>}
    </aside>
  );
}
