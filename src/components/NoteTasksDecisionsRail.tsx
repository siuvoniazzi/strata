import React, { useMemo } from 'react';
import { CheckSquare, Gavel, Minus } from 'lucide-react';
import type {
  DecisionStatus,
  Note,
  ParsedDecision,
  ParsedTask,
  TaskStatus,
  WorkspaceDirectory,
} from '../types';
import { extractInlineMentions, parseNoteItems } from '../utils/markdown';
import { RichInlineText } from './RichInlineText';

const TASK_STATUS_CYCLE: TaskStatus[] = ['todo', 'doing', 'waiting', 'done'];
const DECISION_STATUS_CYCLE: DecisionStatus[] = ['agreed', 'proposed', 'superseded'];

function nextTaskStatus(current: TaskStatus): TaskStatus {
  const idx = TASK_STATUS_CYCLE.indexOf(current);
  return TASK_STATUS_CYCLE[(idx + 1) % TASK_STATUS_CYCLE.length];
}

function nextDecisionStatus(current: DecisionStatus): DecisionStatus {
  const idx = DECISION_STATUS_CYCLE.indexOf(current);
  return DECISION_STATUS_CYCLE[(idx + 1) % DECISION_STATUS_CYCLE.length];
}

interface NoteTasksDecisionsRailProps {
  activeNote: Note;
  allNotes: Note[];
  directory: WorkspaceDirectory;
  showTasks: boolean;
  showDecisions: boolean;
  onHideTasks: () => void;
  onHideDecisions: () => void;
  onUpdateTaskStatus?: (task: ParsedTask, nextStatus: TaskStatus) => void;
  onUpdateDecisionStatus?: (decision: ParsedDecision, nextStatus: DecisionStatus) => void;
  onOpenNote: (noteId: string) => void;
  onOpenNoteByTitle?: (noteTitle: string) => void;
  onSelectPerson?: (personName: string) => void;
  onSelectLabel?: (label: string) => void;
}

export const NoteTasksDecisionsRail: React.FC<NoteTasksDecisionsRailProps> = ({
  activeNote,
  allNotes,
  directory,
  showTasks,
  showDecisions,
  onHideTasks,
  onHideDecisions,
  onUpdateTaskStatus,
  onUpdateDecisionStatus,
  onOpenNote,
  onOpenNoteByTitle,
  onSelectPerson,
  onSelectLabel,
}) => {
  const currentItems = useMemo(
    () => parseNoteItems(activeNote, directory.people),
    [activeNote, directory.people]
  );

  if (!showTasks && !showDecisions) return null;

  const handleOpenNoteLink = (targetTitle: string) => {
    if (onOpenNoteByTitle) {
      onOpenNoteByTitle(targetTitle);
      return;
    }
    const found = allNotes.find((n) => n.title.toLowerCase() === targetTitle.toLowerCase());
    if (found) onOpenNote(found.id);
  };

  const renderInline = (text: string) => (
    <RichInlineText
      text={text}
      people={directory.people}
      clients={directory.clients}
      notes={allNotes}
      onClickPerson={onSelectPerson}
      onClickLabel={onSelectLabel}
      onClickNoteLink={handleOpenNoteLink}
    />
  );

  const bothVisible = showTasks && showDecisions;

  return (
    <div className={`note-side-stack ${bothVisible ? 'is-split' : 'is-single'}`}>
      {showTasks && (
        <section className="note-side-panel note-tasks-panel" aria-label="Tasks in this note">
          <div className="note-side-panel-header">
            <span className="note-side-panel-title">
              <CheckSquare size={14} />
              <span>Tasks</span>
              {currentItems.tasks.length > 0 && (
                <span className="timeline-count-badge">{currentItems.tasks.length}</span>
              )}
            </span>
            <button
              type="button"
              className="btn btn-icon btn-ghost note-side-min-btn"
              onClick={onHideTasks}
              title="Minimize / hide Tasks"
              aria-label="Hide Tasks"
            >
              <Minus size={14} />
            </button>
          </div>

          <div className="note-side-panel-scroll">
            {currentItems.tasks.length === 0 ? (
              <div className="note-side-empty">
                No tasks in this note yet. Type <span className="kbd">/task</span> or{' '}
                <span className="kbd">- [ ]</span>.
              </div>
            ) : (
              currentItems.tasks.map((t) => {
                const inlineMentions = extractInlineMentions(t.text, directory.people);
                const ownerAlreadyInline = Boolean(
                  t.owner &&
                    inlineMentions.some((m) => m.toLowerCase() === t.owner!.toLowerCase())
                );
                const metaParts = [
                  t.owner && !ownerAlreadyInline ? `@${t.owner}` : null,
                  t.dueDate ? `due ${t.dueDate}` : null,
                  t.priority ? t.priority : null,
                ].filter(Boolean);

                return (
                  <div
                    key={t.id}
                    className={`note-side-card ${t.status === 'done' ? 'is-done' : ''}`}
                  >
                    <div className="note-side-card-row">
                      <span className="note-side-card-text">{renderInline(t.text)}</span>
                      {onUpdateTaskStatus ? (
                        <button
                          type="button"
                          className={`status-badge status-${t.status} note-side-status-btn`}
                          onClick={() => onUpdateTaskStatus(t, nextTaskStatus(t.status))}
                          title={`Status: ${t.status.toUpperCase()} — click to change`}
                        >
                          {t.status}
                        </button>
                      ) : (
                        <span className={`status-badge status-${t.status}`}>{t.status}</span>
                      )}
                    </div>
                    {metaParts.length > 0 && (
                      <span className="note-side-card-meta">{metaParts.join(' · ')}</span>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </section>
      )}

      {showDecisions && (
        <section
          className="note-side-panel note-decisions-panel"
          aria-label="Decisions in this note"
        >
          <div className="note-side-panel-header">
            <span className="note-side-panel-title">
              <Gavel size={14} />
              <span>Decisions</span>
              {currentItems.decisions.length > 0 && (
                <span className="timeline-count-badge">{currentItems.decisions.length}</span>
              )}
            </span>
            <button
              type="button"
              className="btn btn-icon btn-ghost note-side-min-btn"
              onClick={onHideDecisions}
              title="Minimize / hide Decisions"
              aria-label="Hide Decisions"
            >
              <Minus size={14} />
            </button>
          </div>

          <div className="note-side-panel-scroll">
            {currentItems.decisions.length === 0 ? (
              <div className="note-side-empty">
                No decisions in this note yet. Type <span className="kbd">/decision</span> or click{' '}
                <strong>Decision</strong>.
              </div>
            ) : (
              currentItems.decisions.map((d) => (
                <div
                  key={d.id}
                  className={`note-side-card ${d.status === 'superseded' ? 'is-done' : ''}`}
                >
                  <div className="note-side-card-row">
                    <span className="note-side-card-text note-side-decision-text">
                      {renderInline(d.text)}
                    </span>
                    {onUpdateDecisionStatus ? (
                      <button
                        type="button"
                        className={`status-badge decision-badge-${d.status} note-side-status-btn`}
                        onClick={() => onUpdateDecisionStatus(d, nextDecisionStatus(d.status))}
                        title={`Decision: ${d.status.toUpperCase()} — click to change`}
                      >
                        {d.status}
                      </button>
                    ) : (
                      <span className={`status-badge decision-badge-${d.status}`}>{d.status}</span>
                    )}
                  </div>
                  {d.rationale && (
                    <span className="note-side-card-rationale">
                      Rationale: {renderInline(d.rationale)}
                    </span>
                  )}
                </div>
              ))
            )}
          </div>
        </section>
      )}
    </div>
  );
};
