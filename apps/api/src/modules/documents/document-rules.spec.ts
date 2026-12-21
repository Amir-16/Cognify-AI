import { DocumentStatus } from '../../generated/prisma/enums';
import {
  buildStorageKey,
  nextStatusAfter,
  sanitizeFilename,
  validateUpload,
} from './document-rules';

const MAX = 25 * 1024 * 1024;

/** AppError keeps its machine code in the response body, not in `message`. */
function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return (err as { getResponse(): { code: string } }).getResponse().code;
  }
  return 'NO_ERROR';
}
const ok = { filename: 'report.pdf', mimeType: 'application/pdf', sizeBytes: 1000 };

describe('validateUpload', () => {
  it('accepts the four supported types and stores a canonical MIME type', () => {
    expect(validateUpload(ok, MAX).mimeType).toBe('application/pdf');
    expect(validateUpload({ ...ok, filename: 'a.TXT', mimeType: 'text/plain' }, MAX).filename).toBe(
      'a.TXT',
    );
    expect(
      validateUpload(
        {
          ...ok,
          filename: 'd.docx',
          mimeType: ' application/vnd.openxmlformats-officedocument.wordprocessingml.document ',
        },
        MAX,
      ).filename,
    ).toBe('d.docx');
  });

  it('accepts the Excel MIME type Windows browsers report for CSV, and normalises it', () => {
    const res = validateUpload(
      { ...ok, filename: 'data.csv', mimeType: 'application/vnd.ms-excel' },
      MAX,
    );
    expect(res.mimeType).toBe('text/csv');
  });

  it.each(['malware.exe', 'noextension', '.pdf', 'archive.pdf.zip', 'page.html', 'doc.doc'])(
    'rejects unsupported file %s',
    (filename) => {
      expect(codeOf(() => validateUpload({ ...ok, filename }, MAX))).toBe('UNSUPPORTED_FILE_TYPE');
    },
  );

  it('rejects a MIME type that contradicts the extension', () => {
    expect(codeOf(() => validateUpload({ ...ok, mimeType: 'text/html' }, MAX))).toBe(
      'FILE_TYPE_MISMATCH',
    );
  });

  it('enforces size limits, including empty files', () => {
    expect(codeOf(() => validateUpload({ ...ok, sizeBytes: MAX + 1 }, MAX))).toBe('FILE_TOO_LARGE');
    expect(codeOf(() => validateUpload({ ...ok, sizeBytes: 0 }, MAX))).toBe('EMPTY_FILE');
    expect(validateUpload({ ...ok, sizeBytes: MAX }, MAX).sizeBytes).toBe(MAX);
  });
});

describe('sanitizeFilename', () => {
  it('drops directories, control characters and bidi overrides', () => {
    expect(sanitizeFilename('../../etc/passwd.txt')).toBe('passwd.txt');
    expect(sanitizeFilename('C:\\Users\\me\\a.pdf')).toBe('a.pdf');
    expect(sanitizeFilename('a\nb\u202e.pdf')).toBe('ab.pdf');
  });

  it('caps the length', () => {
    expect(sanitizeFilename('x'.repeat(400) + '.pdf')).toHaveLength(255);
  });
});

describe('buildStorageKey', () => {
  it('is tenant-prefixed and never contains user input', () => {
    expect(buildStorageKey('org-1', 'doc-1')).toBe('tenants/org-1/documents/doc-1/original');
  });
});

describe('nextStatusAfter', () => {
  const { QUEUED, PROCESSING, READY, FAILED, PENDING_UPLOAD } = DocumentStatus;

  it.each([
    [QUEUED, 'started', PROCESSING],
    [QUEUED, 'completed', READY],
    [PROCESSING, 'completed', READY],
    [FAILED, 'completed', READY], // an operator replayed a dead-lettered document
    [QUEUED, 'failed', FAILED],
    [PROCESSING, 'failed', FAILED],
  ] as const)('%s + %s -> %s', (from, outcome, to) => {
    expect(nextStatusAfter(from, outcome)).toBe(to);
  });

  it.each([
    [PENDING_UPLOAD, 'started'],
    [PENDING_UPLOAD, 'completed'],
    [PROCESSING, 'started'],
    [READY, 'started'],
    [READY, 'completed'],
    [READY, 'failed'],
    [FAILED, 'started'],
  ] as const)('ignores %s + %s (late, duplicate or out of order)', (from, outcome) => {
    expect(nextStatusAfter(from, outcome)).toBeNull();
  });
});
