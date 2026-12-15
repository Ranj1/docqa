export type Role = 'owner' | 'admin' | 'member' | 'viewer';

export interface User {
  id: string;
  email: string;
  name: string;
}

export interface Workspace {
  id: string;
  name: string;
  role: Role;
  memberCount: number;
  createdAt: string;
}

export interface Member {
  userId: string;
  email: string;
  name: string;
  role: Role;
  joinedAt: string;
}

export type DocumentStatus = 'uploading' | 'queued' | 'processing' | 'ready' | 'failed' | 'deleting';

export interface DocumentItem {
  id: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  status: DocumentStatus;
  errorMessage: string | null;
  pageCount: number | null;
  chunkCount: number | null;
  uploadedBy: string | null;
  createdAt: string;
}

export interface Conversation {
  id: string;
  title: string | null;
  updatedAt: string;
}

export interface Source {
  n: number;
  chunkId: string;
  documentId: string;
  fileName: string;
  pageStart: number | null;
  pageEnd: number | null;
  content: string;
  distance: number;
  /** Where vector search and keyword search placed this chunk (1 = best); missing if that search didn't find it. */
  vectorRank?: number;
  keywordRank?: number;
  /** The reranker's score: 3 = answers the question, 2 = partly, 1 = same topic only, 0 = unrelated. */
  rerankScore?: number;
}

export interface Message {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  status: 'complete' | 'stopped' | 'error';
  sources: Source[];
  citations: number[];
  createdAt: string;
}
