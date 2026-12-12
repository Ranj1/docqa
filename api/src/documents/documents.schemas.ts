import { z } from 'zod';
import { config } from '../config/env.js';

/**
 * File types we accept, by extension. The API decides the MIME type from
 * this list instead of trusting what the client says. The worker checks the
 * file's real content again later, because an extension can lie.
 */
export const FILE_TYPES = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  txt: 'text/plain',
  md: 'text/markdown',
} as const;

export type FileExtension = keyof typeof FILE_TYPES;

export function extensionOf(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  return dot === -1 ? '' : fileName.slice(dot + 1).toLowerCase();
}

const isAllowedExtension = (ext: string): ext is FileExtension => Object.hasOwn(FILE_TYPES, ext);

/** Keeps only the last part of a path and removes control characters. */
function cleanFileName(raw: string): string {
  const lastPart = raw.split(/[/\\]/).pop() ?? '';
  return lastPart.replace(/[\u0000-\u001f\u007f]/g, '').trim();
}

const maxMb = Math.round(config.storage.maxUploadBytes / (1024 * 1024));

export const createDocumentSchema = z.object({
  fileName: z
    .string()
    .transform(cleanFileName)
    .pipe(z.string().min(1, 'File name is required.').max(255, 'File name is too long.'))
    .refine((name) => isAllowedExtension(extensionOf(name)), {
      message: `Only these file types are allowed: ${Object.keys(FILE_TYPES).join(', ')}.`,
    }),
  sizeBytes: z
    .number()
    .int()
    .positive('The file is empty.')
    .max(config.storage.maxUploadBytes, `Files can be at most ${maxMb} MB.`),
});

export const documentIdSchema = z.uuid();

export function mimeTypeFor(fileName: string): string {
  const ext = extensionOf(fileName);
  return isAllowedExtension(ext) ? FILE_TYPES[ext] : 'application/octet-stream';
}
