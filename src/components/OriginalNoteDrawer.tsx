import React, { useState } from 'react';
import { Check, Code2, Copy, Eye, History, RotateCcw, X } from 'lucide-react';
import type { Note, WorkspaceDirectory } from '../types';
import { RichMarkdown } from './RichMarkdown';

interface OriginalNoteDrawerProps {
  note: Note;
  allNotes: Note[];
  directory: WorkspaceDirectory;
  isOpen: boolean;
  onClose: () => void;
  onRestoreOriginal?: () => void;
}

function formatCapturedTimestamp(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  return new Date(ms).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export const OriginalNoteDrawer: React.FC<OriginalNoteDrawerProps> = ({
  note,
  allNotes,
  directory,
  isOpen,
  onClose,
  onRestoreOriginal,
}) => {
  const [showRaw, setShowRaw] = useState(false);
  const [copied, setCopied] = useState(false);

  const original = note.originalBeforeAi;
  if (!original || !isOpen) return null;

  const handleCopy = () => {
    const payload = original.title
      ? `# ${original.title}\n\n${original.body}`
      : original.body;
    navigator.clipboard?.writeText(payload).catch(() => {});
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };

  return (
    <section
      className="original-note-drawer no-print"
      aria-label="Original note preserved before AI restructuring"
    >
      <div className="original-note-drawer-header">
        <div className="original-note-drawer-title">
          <History size={13} />
          <span>Original note (before AI restructuring)</span>
          <span className="original-note-drawer-meta">
            Saved {formatCapturedTimestamp(original.capturedAt)}
            {original.provider ? ` · ${original.provider}` : ''}
          </span>
        </div>

        <div className="original-note-drawer-actions">
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            onClick={() => setShowRaw((v) => !v)}
            title={showRaw ? 'Show rendered view' : 'Show raw Markdown'}
          >
            {showRaw ? <Eye size={11.5} /> : <Code2 size={11.5} />}
            <span>{showRaw ? 'Rendered' : 'Raw'}</span>
          </button>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            onClick={handleCopy}
            title="Copy original Markdown to clipboard"
          >
            {copied ? <Check size={11.5} /> : <Copy size={11.5} />}
            <span>{copied ? 'Copied' : 'Copy'}</span>
          </button>
          {onRestoreOriginal && (
            <button
              type="button"
              className="btn btn-xs btn-soft"
              onClick={onRestoreOriginal}
              title="Replace current note content with this original version (undoable with Ctrl/Cmd+Z)"
            >
              <RotateCcw size={11.5} />
              <span>Restore Original</span>
            </button>
          )}
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            onClick={onClose}
            title="Hide original note"
            aria-label="Hide original note"
          >
            <X size={12} />
          </button>
        </div>
      </div>

      {original.title && original.title !== note.title && (
        <div className="original-note-drawer-orig-title">
          <span className="original-note-drawer-orig-title-label">Original title:</span>{' '}
          <strong>{original.title}</strong>
        </div>
      )}

      <div className="original-note-drawer-body">
        {!original.body.trim() ? (
          <p style={{ margin: 0, color: 'var(--text-muted)', fontSize: 12.5, fontStyle: 'italic' }}>
            (Empty body)
          </p>
        ) : showRaw ? (
          <pre className="original-note-drawer-raw">{original.body}</pre>
        ) : (
          <RichMarkdown
            markdown={original.body}
            people={directory.people}
            clients={directory.clients}
            notes={allNotes}
            compact
          />
        )}
      </div>
    </section>
  );
};
