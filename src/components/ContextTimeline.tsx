import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowDownLeft,
  ArrowLeft,
  Clock,
  Hash,
  History,
  Link2,
  Loader2,
  MessageSquare,
  Minus,
  PanelRightClose,
  RefreshCw,
  Send,
  Sparkles,
  User,
} from 'lucide-react';
import type {
  AiConfig,
  AiPrivacyReport,
  DecisionStatus,
  Note,
  ParsedDecision,
  ParsedTask,
  RelatedNoteMatch,
  TaskStatus,
  WorkspaceDirectory,
} from '../types';
import {
  askWorkspaceWithAiOrFallback,
  buildLocalTimelineSummary,
  clearCachedTimelineSummaries,
  formatAiEngineLabel,
  getCachedTimelineSummary,
  isExternalAiConfigured,
  summarizeTimelineNotesWithAiOrFallback,
  type TimelineNoteSummary,
} from '../utils/aiProvider';
import { computeContextRadar } from '../utils/contextEngine';
import {
  extractInlineLabels,
  extractInlineMentions,
  formatPersonMention,
  getAllNoteLabels,
  parseNoteItems,
  resolveKnownPersonName,
} from '../utils/markdown';
import { AiLoadingState } from './AiLoadingState';
import { AiPrivacyInlineControls, AiPrivacyPromptDrawer } from './AiPrivacyBadge';
import { RichInlineText } from './RichInlineText';
import { RichMarkdown } from './RichMarkdown';

const TASK_STATUS_CYCLE: TaskStatus[] = ['todo', 'doing', 'waiting', 'done'];
const DECISION_STATUS_CYCLE: DecisionStatus[] = ['agreed', 'proposed', 'superseded'];

interface ContextTimelineProps {
  activeNote: Note;
  allNotes: Note[];
  directory: WorkspaceDirectory;
  aiConfig: AiConfig;
  variant?: 'rail' | 'drawer';
  requestedTab?: 'timeline' | 'ask' | 'tasks' | 'decisions' | null;
  onClearRequestedTab?: () => void;
  onInsertIntoActiveNote: (markdownSnippet: string) => void;
  onOpenNote: (noteId: string) => void;
  onOpenNoteByTitle?: (noteTitle: string) => void;
  onSelectPerson?: (personName: string) => void;
  onSelectLabel?: (label: string) => void;
  onToggleRemoteTaskStatus?: (task: ParsedTask, nextStatus: TaskStatus) => void;
  onUpdateActiveTaskStatus?: (task: ParsedTask, nextStatus: TaskStatus) => void;
  onUpdateActiveDecisionStatus?: (decision: ParsedDecision, nextStatus: DecisionStatus) => void;
  onCollapse: () => void;
}

function toLocalYmd(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function hasMatchingCreatedAtDay(note: Note): boolean {
  if (!note.createdAt) return false;
  const parsed = Date.parse(note.createdAt);
  if (Number.isNaN(parsed)) return false;
  if (!note.date) return true;
  return toLocalYmd(parsed) === note.date;
}

function getNoteCreationMs(note: Note): number {
  if (hasMatchingCreatedAtDay(note)) {
    return Date.parse(note.createdAt);
  }
  if (note.date) {
    const parsed = Date.parse(`${note.date}T12:00:00`);
    if (!Number.isNaN(parsed)) return parsed;
  }
  if (note.createdAt) {
    const parsed = Date.parse(note.createdAt);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return 0;
}

function formatCreationPoint(
  note: Note,
  referenceMs: number
): { dateLabel: string; timeLabel: string | null; relativeLabel: string } {
  const ms = getNoteCreationMs(note);
  const d = new Date(ms || Date.now());
  const refDate = new Date(referenceMs || Date.now());
  const sameYear = d.getFullYear() === refDate.getFullYear();

  const dateLabel = d.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  });

  const timeLabel = hasMatchingCreatedAtDay(note)
    ? d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })
    : null;

  const diffDays = Math.round((referenceMs - ms) / (1000 * 60 * 60 * 24));
  let relativeLabel = 'Same day';
  if (diffDays === 1) relativeLabel = '1d ago';
  else if (diffDays > 1 && diffDays < 14) relativeLabel = `${diffDays}d ago`;
  else if (diffDays >= 14 && diffDays < 60) relativeLabel = `${Math.round(diffDays / 7)}w ago`;
  else if (diffDays >= 60 && diffDays < 365) relativeLabel = `${Math.round(diffDays / 30)}mo ago`;
  else if (diffDays >= 365) relativeLabel = `${Math.round(diffDays / 365)}y ago`;
  else if (diffDays < 0) relativeLabel = `+${Math.abs(diffDays)}d`;

  return { dateLabel, timeLabel, relativeLabel };
}

function formatGapLabel(newerMs: number, olderMs: number): string | null {
  const diffDays = Math.round((newerMs - olderMs) / (1000 * 60 * 60 * 24));
  if (diffDays < 2) return null;
  if (diffDays < 14) return `${diffDays} days earlier`;
  if (diffDays < 60) return `${Math.round(diffDays / 7)} weeks earlier`;
  if (diffDays < 365) return `${Math.round(diffDays / 30)} months earlier`;
  return `${Math.round(diffDays / 365)} years earlier`;
}

function collectNotePersons(note: Note, knownPeople: WorkspaceDirectory['people']): string[] {
  const byLower = new Map<string, string>();
  const rawPeople = [
    ...note.participants,
    ...extractInlineMentions(`${note.title}\n${note.body}`, knownPeople),
  ];
  for (const raw of rawPeople) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const resolved = resolveKnownPersonName(trimmed, knownPeople);
    const key = resolved.toLowerCase();
    if (!byLower.has(key)) {
      byLower.set(key, resolved);
    }
  }
  return Array.from(byLower.values());
}

function collectAllLabels(note: Note): string[] {
  return Array.from(new Set([...getAllNoteLabels(note), ...extractInlineLabels(note.title)]));
}

interface TimelineEntryData {
  match: RelatedNoteMatch;
  creationMs: number;
  dateLabel: string;
  timeLabel: string | null;
  relativeLabel: string;
  labels: string[];
  persons: string[];
  gapFromPrevious: string | null;
}

export const ContextTimeline: React.FC<ContextTimelineProps> = ({
  activeNote,
  allNotes,
  directory,
  aiConfig,
  variant = 'rail',
  requestedTab,
  onClearRequestedTab,
  onInsertIntoActiveNote,
  onOpenNote,
  onOpenNoteByTitle,
  onSelectPerson,
  onSelectLabel,
  onUpdateActiveTaskStatus,
  onUpdateActiveDecisionStatus,
  onCollapse,
}) => {
  const [localTab, setLocalTab] = useState<'timeline' | 'ask' | 'tasks' | 'decisions'>('timeline');
  const effectiveTab = requestedTab ?? localTab;
  const tab =
    variant === 'rail'
      ? effectiveTab === 'ask'
        ? 'ask'
        : 'timeline'
      : effectiveTab;

  const handleSelectTab = (next: 'timeline' | 'ask' | 'tasks' | 'decisions') => {
    onClearRequestedTab?.();
    setLocalTab(next);
  };

  const [askQuery, setAskQuery] = useState('');
  const [askLoading, setAskLoading] = useState(false);
  const [showAskPrivacyPrompt, setShowAskPrivacyPrompt] = useState(false);
  const [askResult, setAskResult] = useState<{
    answerMarkdown: string;
    citedNotes: Note[];
    usedProvider: string;
    privacyReport?: AiPrivacyReport;
  } | null>(null);

  const radar = useMemo(
    () => computeContextRadar(activeNote, allNotes, directory),
    [activeNote, allNotes, directory]
  );

  const currentItems = useMemo(
    () => parseNoteItems(activeNote, directory.people),
    [activeNote, directory.people]
  );

  const activeCreationMs = useMemo(() => getNoteCreationMs(activeNote), [activeNote]);

  const timelineEntries = useMemo<TimelineEntryData[]>(() => {
    const sorted = [...radar.relatedNotes].sort(
      (a, b) => getNoteCreationMs(b.note) - getNoteCreationMs(a.note)
    );

    let prevMs = activeCreationMs;
    return sorted.map((match) => {
      const creationMs = getNoteCreationMs(match.note);
      const { dateLabel, timeLabel, relativeLabel } = formatCreationPoint(
        match.note,
        activeCreationMs
      );
      const gapFromPrevious = formatGapLabel(prevMs, creationMs);
      prevMs = creationMs;

      return {
        match,
        creationMs,
        dateLabel,
        timeLabel,
        relativeLabel,
        labels: collectAllLabels(match.note),
        persons: collectNotePersons(match.note, directory.people),
        gapFromPrevious,
      };
    });
  }, [radar.relatedNotes, activeCreationMs, directory.people]);

  const externalAiEnabled = isExternalAiConfigured(aiConfig);
  const [generatedSummaries, setGeneratedSummaries] = useState<
    Record<string, TimelineNoteSummary>
  >({});
  const [summaryRefreshNonce, setSummaryRefreshNonce] = useState(0);

  const aiConfigKey = `${aiConfig.provider}|${aiConfig.model}|${aiConfig.azureDeployment || ''}|${aiConfig.language || 'en'}|${aiConfig.apiKey.trim() ? '1' : '0'}`;

  const timelineSummaryState = useMemo(() => {
    const resolved: Record<string, TimelineNoteSummary> = {};
    const missingForAi: Note[] = [];

    for (const entry of timelineEntries) {
      const n = entry.match.note;
      const entryKey = `${n.id}:${n.updatedAt}:${n.body.length}:${aiConfigKey}:${summaryRefreshNonce}`;
      const fromState = generatedSummaries[entryKey];
      if (fromState) {
        resolved[n.id] = fromState;
        continue;
      }

      const cached = getCachedTimelineSummary(n, aiConfig);
      if (cached) {
        resolved[n.id] = cached;
        continue;
      }

      if (!n.body.trim()) {
        resolved[n.id] = {
          summary: '',
          source: 'local',
          provider: 'Local Smart Engine',
        };
        continue;
      }

      if (!externalAiEnabled) {
        resolved[n.id] = {
          summary: buildLocalTimelineSummary(n, directory),
          source: 'local',
          provider: 'Local Smart Engine',
        };
      } else {
        missingForAi.push(n);
      }
    }

    return { resolved, missingForAi };
  }, [
    timelineEntries,
    generatedSummaries,
    aiConfig,
    aiConfigKey,
    externalAiEnabled,
    directory,
    summaryRefreshNonce,
  ]);

  const missingAiNotesKey = useMemo(
    () =>
      timelineSummaryState.missingForAi
        .map((n) => `${n.id}:${n.updatedAt}:${n.body.length}`)
        .join('|'),
    [timelineSummaryState.missingForAi]
  );

  useEffect(() => {
    if (tab !== 'timeline' || !externalAiEnabled || !missingAiNotesKey) return;
    const notesToFetch = timelineSummaryState.missingForAi;
    if (notesToFetch.length === 0) return;

    let cancelled = false;
    const delayMs = summaryRefreshNonce > 0 ? 50 : 400;
    const timer = window.setTimeout(() => {
      void summarizeTimelineNotesWithAiOrFallback(notesToFetch, directory, aiConfig).then(
        (generated) => {
          if (cancelled) return;
          setGeneratedSummaries((prev) => {
            const next = { ...prev };
            for (const n of notesToFetch) {
              const summary = generated[n.id];
              if (summary) {
                const entryKey = `${n.id}:${n.updatedAt}:${n.body.length}:${aiConfigKey}:${summaryRefreshNonce}`;
                next[entryKey] = summary;
              }
            }
            return next;
          });
        }
      );
    }, delayMs);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    tab,
    externalAiEnabled,
    missingAiNotesKey,
    timelineSummaryState.missingForAi,
    directory,
    aiConfig,
    aiConfigKey,
    summaryRefreshNonce,
  ]);

  const isAnySummaryLoading =
    tab === 'timeline' && externalAiEnabled && timelineSummaryState.missingForAi.length > 0;

  const handleRefreshTimelineSummaries = () => {
    const ids = timelineEntries.map((e) => e.match.note.id);
    if (ids.length === 0) return;
    clearCachedTimelineSummaries(ids);
    setSummaryRefreshNonce((n) => n + 1);
  };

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

  const handlePullPrepBrief = () => {
    const lines: string[] = ['## Carry-Forward Context & Prep'];
    if (radar.priorDecisions.length > 0) {
      lines.push('### Recent Decisions');
      for (const d of radar.priorDecisions.slice(0, 3)) {
        lines.push(`- Ref [${d.status.toUpperCase()}]: ${d.text} (from [[${d.noteTitle}]])`);
      }
    }
    if (radar.carryForwardTasks.length > 0) {
      lines.push('### Open Follow-Ups');
      for (const t of radar.carryForwardTasks.slice(0, 5)) {
        const ownerPart = t.owner ? ` ${formatPersonMention(t.owner)}` : '';
        const duePart = t.dueDate ? ` due:${t.dueDate}` : '';
        lines.push(`- [ ] ${t.text}${ownerPart}${duePart} (from [[${t.noteTitle}]])`);
      }
    }
    onInsertIntoActiveNote(lines.join('\n'));
  };

  const executeAsk = async (rawQuery: string) => {
    const trimmed = rawQuery.trim();
    if (!trimmed) return;
    setAskLoading(true);
    try {
      const res = await askWorkspaceWithAiOrFallback(trimmed, allNotes, directory, aiConfig);
      setAskResult(res);
    } finally {
      setAskLoading(false);
    }
  };

  const handleRunAsk = async (e?: React.FormEvent) => {
    e?.preventDefault();
    await executeAsk(askQuery);
  };

  const isDrawer = variant === 'drawer';

  return (
    <aside
      className={
        isDrawer
          ? 'context-radar context-timeline'
          : 'context-timeline-rail note-side-panel'
      }
      aria-label="Related Notes Timeline"
    >
      <div className={isDrawer ? 'radar-header' : 'note-side-panel-header'}>
        <span className={isDrawer ? 'radar-title' : 'note-side-panel-title'}>
          {!isDrawer && tab === 'ask' ? (
            <>
              <button
                type="button"
                className="btn btn-icon btn-ghost note-side-min-btn"
                title="Back to Timeline"
                aria-label="Back to Timeline"
                onClick={() => handleSelectTab('timeline')}
              >
                <ArrowLeft size={14} />
              </button>
              <MessageSquare size={14} />
              <span>Ask &amp; Pull</span>
            </>
          ) : (
            <>
              <History size={14} />
              <span>Timeline</span>
              {timelineEntries.length > 0 && (
                <span className="timeline-count-badge">{timelineEntries.length}</span>
              )}
            </>
          )}
        </span>

        <div className="note-side-header-actions">
          {tab === 'timeline' && externalAiEnabled && timelineEntries.length > 0 && (
            <button
              type="button"
              className="btn btn-icon btn-ghost note-side-min-btn"
              title={
                isAnySummaryLoading
                  ? 'Summarizing timeline notes…'
                  : `Refresh AI summaries (${formatAiEngineLabel(aiConfig)})`
              }
              aria-label="Refresh timeline AI summaries"
              disabled={isAnySummaryLoading}
              onClick={handleRefreshTimelineSummaries}
            >
              <RefreshCw
                size={12.5}
                className={isAnySummaryLoading ? 'ai-spin' : undefined}
              />
            </button>
          )}
          {!isDrawer && (
            <button
              type="button"
              className={`btn btn-icon note-side-min-btn ${tab === 'ask' ? 'btn-soft' : 'btn-ghost'}`}
              title={tab === 'ask' ? 'Back to Timeline' : 'Ask across workspace & pull citations'}
              aria-label={tab === 'ask' ? 'Back to Timeline' : 'Ask & Pull'}
              onClick={() => handleSelectTab(tab === 'ask' ? 'timeline' : 'ask')}
            >
              <MessageSquare size={13} />
            </button>
          )}
          <button
            type="button"
            className="btn btn-icon btn-ghost note-side-min-btn"
            title={isDrawer ? 'Close panel' : 'Minimize / hide Timeline'}
            aria-label={isDrawer ? 'Close panel' : 'Hide Timeline'}
            onClick={onCollapse}
          >
            {isDrawer ? <PanelRightClose size={15} /> : <Minus size={14} />}
          </button>
        </div>
      </div>

      {isDrawer && (
        <div className="radar-tabs radar-tabs-four">
          <button
            type="button"
            className={`radar-tab ${tab === 'timeline' ? 'active' : ''}`}
            onClick={() => handleSelectTab('timeline')}
          >
            Timeline ({timelineEntries.length})
          </button>
          <button
            type="button"
            className={`radar-tab ${tab === 'tasks' ? 'active' : ''}`}
            onClick={() => handleSelectTab('tasks')}
          >
            Tasks ({currentItems.tasks.length + radar.carryForwardTasks.length})
          </button>
          <button
            type="button"
            className={`radar-tab ${tab === 'decisions' ? 'active' : ''}`}
            onClick={() => handleSelectTab('decisions')}
          >
            Decisions ({currentItems.decisions.length + radar.priorDecisions.length})
          </button>
          <button
            type="button"
            className={`radar-tab ${tab === 'ask' ? 'active' : ''}`}
            onClick={() => handleSelectTab('ask')}
          >
            Ask
          </button>
        </div>
      )}

      <div className="radar-scroll timeline-scroll">
        {tab === 'timeline' && (
          <>
            {(radar.carryForwardTasks.length > 0 || radar.priorDecisions.length > 0) && (
              <div className="timeline-prep-strip">
                <span className="timeline-prep-text">
                  {radar.carryForwardTasks.length} open task(s) · {radar.priorDecisions.length} decision(s)
                </span>
                <button type="button" className="btn btn-xs btn-soft" onClick={handlePullPrepBrief}>
                  <ArrowDownLeft size={12} /> Pull Prep
                </button>
              </div>
            )}

            <div className="timeline-track">
              <div className="timeline-spine" aria-hidden="true" />

              {/* Top Anchor: Current / Active Note */}
              <div className="timeline-anchor-now">
                <span className="timeline-anchor-dot" aria-hidden="true" />
                <div className="timeline-anchor-label">
                  <span className="timeline-anchor-tag">Active Note</span>
                  <span className="timeline-anchor-date">{activeNote.date}</span>
                </div>
              </div>

              {timelineEntries.length === 0 ? (
                <div className="timeline-empty-state">
                  <Clock size={18} className="timeline-empty-icon" />
                  <div className="timeline-empty-title">No related notes on timeline yet</div>
                  <p className="timeline-empty-desc">
                    Add a <strong>#label</strong>, <strong>@person</strong>, or{' '}
                    <strong>[[note link]]</strong> — qualifying past notes will flow up to their
                    creation point here.
                  </p>
                </div>
              ) : (
                <div className="timeline-entries">
                  {timelineEntries.map((entry, idx) => {
                    const { note, reasons, snippet } = entry.match;
                    const client = note.clientId
                      ? directory.clients.find((c) => c.id === note.clientId)
                      : undefined;
                    const summaryEntry = timelineSummaryState.resolved[note.id];
                    const isSummarizing =
                      externalAiEnabled && Boolean(note.body.trim()) && !summaryEntry;
                    const summaryText = summaryEntry?.summary ?? '';
                    const isAiBacked = summaryEntry?.source === 'ai';

                    return (
                      <React.Fragment key={`${activeNote.id}-${note.id}`}>
                        {entry.gapFromPrevious && (
                          <div className="timeline-gap-row">
                            <span className="timeline-gap-tick" aria-hidden="true" />
                            <span className="timeline-gap-chip">{entry.gapFromPrevious}</span>
                          </div>
                        )}

                        <div className="timeline-entry">
                          {/* Reference point on the vertical timeline spine */}
                          <div
                            className="timeline-node-col"
                            style={{ animationDelay: `${Math.min(idx, 10) * 80 + 750}ms` }}
                            aria-hidden="true"
                          >
                            <span className="timeline-node">
                              <span
                                className="timeline-node-ring"
                                style={{ animationDelay: `${Math.min(idx, 10) * 80 + 850}ms` }}
                              />
                            </span>
                            <span className="timeline-connector" />
                          </div>

                          {/* Note Object flowing to its creation point */}
                          <div
                            className="timeline-entry-body"
                            style={{ animationDelay: `${Math.min(idx, 10) * 80}ms` }}
                          >
                            <div className="timeline-point-meta">
                              <span className="timeline-point-date">
                                {entry.dateLabel}
                                {entry.timeLabel ? ` · ${entry.timeLabel}` : ''}
                              </span>
                              <span className="timeline-point-rel">{entry.relativeLabel}</span>
                            </div>

                            <article
                              className="timeline-note-card"
                              style={{ animationDelay: `${Math.min(idx, 10) * 80}ms` }}
                            >
                              <div className="timeline-card-header">
                                <button
                                  type="button"
                                  className="timeline-note-title"
                                  onClick={() => onOpenNote(note.id)}
                                  title={`Open "${note.title || 'Untitled'}"`}
                                >
                                  {client && (
                                    <span
                                      className="timeline-client-dot"
                                      style={{ backgroundColor: client.color }}
                                      title={client.name}
                                    />
                                  )}
                                  <span>{note.title || 'Untitled'}</span>
                                </button>
                              </div>

                              {/* Short AI Summary */}
                              {isSummarizing ? (
                                <div
                                  className="timeline-note-summary timeline-note-summary-loading"
                                  aria-live="polite"
                                >
                                  <Loader2 size={11} className="ai-spin timeline-summary-icon" />
                                  <span className="timeline-summary-loading-text">
                                    Summarizing…
                                  </span>
                                </div>
                              ) : summaryText ? (
                                <p
                                  className={`timeline-note-summary ${isAiBacked ? 'is-ai' : ''}`}
                                  title={
                                    isAiBacked
                                      ? `AI summary · ${summaryEntry.provider}\n\n${summaryText}`
                                      : `Smart summary (configure an AI provider in Settings for LLM summaries)\n\n${summaryText}`
                                  }
                                >
                                  <Sparkles
                                    size={11}
                                    className="timeline-summary-icon"
                                    aria-hidden="true"
                                  />
                                  <span className="timeline-summary-text">{summaryText}</span>
                                </p>
                              ) : null}

                              {/* Persons */}
                              {entry.persons.length > 0 && (
                                <div className="timeline-meta-row" aria-label="People">
                                  {entry.persons.map((person) => (
                                    <button
                                      key={person}
                                      type="button"
                                      className="pill pill-person timeline-pill"
                                      onClick={() => onSelectPerson?.(person)}
                                      title={`Filter or view ${person}`}
                                    >
                                      <User size={10} />
                                      <span>{person}</span>
                                    </button>
                                  ))}
                                </div>
                              )}

                              {/* Labels */}
                              {entry.labels.length > 0 && (
                                <div className="timeline-meta-row" aria-label="Labels">
                                  {entry.labels.map((label) => (
                                    <button
                                      key={label}
                                      type="button"
                                      className="pill pill-label timeline-pill"
                                      onClick={() => onSelectLabel?.(label)}
                                      title={`View #${label}`}
                                    >
                                      <Hash size={10} />
                                      <span>{label}</span>
                                    </button>
                                  ))}
                                </div>
                              )}

                              <div className="timeline-card-footer">
                                <span className="timeline-reasons" title={reasons.join(' · ')}>
                                  {reasons.slice(0, 2).join(' · ')}
                                </span>
                                <div className="timeline-card-actions">
                                  <button
                                    type="button"
                                    className="btn btn-xs"
                                    onClick={() =>
                                      onInsertIntoActiveNote(`See [[${note.title}]] (${note.date})`)
                                    }
                                    title="Insert [[link]] into active note"
                                  >
                                    [[Link]]
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-xs"
                                    onClick={() =>
                                      onInsertIntoActiveNote(
                                        `> From [[${note.title}]] (${note.date}): "${snippet}"`
                                      )
                                    }
                                    title="Quote snippet into active note"
                                  >
                                    Quote
                                  </button>
                                </div>
                              </div>
                            </article>
                          </div>
                        </div>
                      </React.Fragment>
                    );
                  })}
                </div>
              )}
            </div>
          </>
        )}

        {tab === 'ask' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <form
              onSubmit={handleRunAsk}
              aria-busy={askLoading}
              style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
            >
              <label style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)' }}>
                <MessageSquare size={13} style={{ verticalAlign: '-2px', marginRight: 5 }} />
                Ask across all notes &amp; pull into active note
              </label>
              <div style={{ display: 'flex', gap: 6 }}>
                <input
                  id="radar-ask-input"
                  type="text"
                  className="form-input"
                  style={{ flex: 1, fontSize: 12.5 }}
                  placeholder="e.g., What decisions or blockers came up recently?"
                  value={askQuery}
                  onChange={(e) => setAskQuery(e.target.value)}
                />
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={askLoading || !askQuery.trim()}
                  title={askLoading ? 'AI request in progress…' : 'Ask workspace'}
                  aria-label={askLoading ? 'AI request in progress' : 'Ask workspace'}
                >
                  {askLoading ? <Loader2 size={13} className="ai-spin" /> : <Send size={13} />}
                </button>
              </div>
              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                {['Recent decisions', 'Open high priority tasks', 'Unresolved blockers'].map((preset) => {
                  const isRunningPreset = askLoading && askQuery === preset;
                  return (
                    <button
                      key={preset}
                      type="button"
                      className={`btn btn-xs ${isRunningPreset ? 'btn-soft' : 'btn-ghost'}`}
                      disabled={askLoading}
                      onClick={() => {
                        setAskQuery(preset);
                        executeAsk(preset);
                      }}
                    >
                      {isRunningPreset && <Loader2 size={11} className="ai-spin" />}
                      {preset}
                    </button>
                  );
                })}
              </div>
            </form>

            {askLoading && (
              <AiLoadingState
                compact
                title="Synthesizing answer across workspace notes…"
                subtitle="Scanning matching notes, tasks, and decisions"
                providerLabel={formatAiEngineLabel(aiConfig)}
              />
            )}

            {!askLoading && askResult && (
              <div className="radar-card" style={{ gap: 10 }}>
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    gap: 6,
                    fontSize: 11,
                    color: 'var(--text-muted)',
                  }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <span>
                      <Sparkles size={11} style={{ verticalAlign: '-1px', marginRight: 4 }} />
                      {askResult.usedProvider}
                    </span>
                    <AiPrivacyInlineControls
                      report={askResult.privacyReport}
                      isOpen={showAskPrivacyPrompt}
                      onToggleOpen={() => setShowAskPrivacyPrompt((v) => !v)}
                      compact
                    />
                  </span>
                  <button
                    type="button"
                    className="btn btn-xs btn-soft"
                    onClick={() => onInsertIntoActiveNote(askResult.answerMarkdown)}
                  >
                    <ArrowDownLeft size={11} /> Insert into Note
                  </button>
                </div>

                <AiPrivacyPromptDrawer
                  report={askResult.privacyReport}
                  isOpen={showAskPrivacyPrompt}
                />

                <RichMarkdown
                  markdown={askResult.answerMarkdown}
                  people={directory.people}
                  clients={directory.clients}
                  notes={allNotes}
                  compact
                  onClickPerson={onSelectPerson}
                  onClickLabel={onSelectLabel}
                  onClickNoteLink={handleOpenNoteLink}
                />

                {askResult.citedNotes.length > 0 && (
                  <div className="radar-cited-sources">
                    <span className="radar-cited-label">Sources</span>
                    <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                      {askResult.citedNotes.map((cn) => (
                        <button
                          key={cn.id}
                          type="button"
                          className="pill pill-link"
                          onClick={() => onOpenNote(cn.id)}
                        >
                          ↗ {cn.title}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {tab === 'tasks' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div className="radar-section-title">
              Tasks ({currentItems.tasks.length + radar.carryForwardTasks.length})
            </div>
            {currentItems.tasks.length === 0 && radar.carryForwardTasks.length === 0 ? (
              <div className="note-side-empty">
                No tasks in this note or related notes yet. Type <span className="kbd">/task</span>{' '}
                or <span className="kbd">- [ ]</span>.
              </div>
            ) : (
              <>
                {[
                  ...currentItems.tasks.map((t) => ({ item: t, isRelated: false })),
                  ...radar.carryForwardTasks.map((t) => ({ item: t, isRelated: true })),
                ].map(({ item: t, isRelated }, idx, arr) => {
                  const showDivider =
                    isRelated && idx > 0 && !arr[idx - 1].isRelated;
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
                  const nextStatus =
                    TASK_STATUS_CYCLE[
                      (TASK_STATUS_CYCLE.indexOf(t.status) + 1) % TASK_STATUS_CYCLE.length
                    ];
                  return (
                    <React.Fragment key={`${isRelated ? 'rel-' : ''}${t.id}`}>
                      {showDivider && (
                        <div className="note-side-related-divider">
                          <span>From related notes ({radar.carryForwardTasks.length})</span>
                        </div>
                      )}
                      <div
                        className={`note-side-card ${isRelated ? 'note-side-card-related' : ''} ${
                          t.status === 'done' ? 'is-done' : ''
                        }`}
                      >
                        <div className="note-side-card-row">
                          <span className="note-side-card-text">{renderInline(t.text)}</span>
                          {onUpdateActiveTaskStatus ? (
                            <button
                              type="button"
                              className={`status-badge status-${t.status} note-side-status-btn`}
                              onClick={() => onUpdateActiveTaskStatus(t, nextStatus)}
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
                        {isRelated && (
                          <div className="note-side-related-footer">
                            <span className="note-side-related-tag">
                              <Link2 size={10} />
                              Related
                            </span>
                            <button
                              type="button"
                              className="note-side-source-btn"
                              onClick={() => onOpenNote(t.noteId)}
                              title={`Open "${t.noteTitle}" (${t.noteDate})`}
                            >
                              ↗ {t.noteTitle}
                            </button>
                          </div>
                        )}
                      </div>
                    </React.Fragment>
                  );
                })}
              </>
            )}
          </div>
        )}

        {tab === 'decisions' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div className="radar-section-title">
              Decisions ({currentItems.decisions.length + radar.priorDecisions.length})
            </div>
            {currentItems.decisions.length === 0 && radar.priorDecisions.length === 0 ? (
              <div className="note-side-empty">
                No decisions in this note or related notes yet. Type{' '}
                <span className="kbd">/decision</span> or click <strong>Decision</strong>.
              </div>
            ) : (
              <>
                {[
                  ...currentItems.decisions.map((d) => ({ item: d, isRelated: false })),
                  ...radar.priorDecisions.map((d) => ({ item: d, isRelated: true })),
                ].map(({ item: d, isRelated }, idx, arr) => {
                  const showDivider =
                    isRelated && idx > 0 && !arr[idx - 1].isRelated;
                  const nextStatus =
                    DECISION_STATUS_CYCLE[
                      (DECISION_STATUS_CYCLE.indexOf(d.status) + 1) % DECISION_STATUS_CYCLE.length
                    ];
                  return (
                    <React.Fragment key={`${isRelated ? 'rel-' : ''}${d.id}`}>
                      {showDivider && (
                        <div className="note-side-related-divider">
                          <span>From related notes ({radar.priorDecisions.length})</span>
                        </div>
                      )}
                      <div
                        className={`note-side-card ${isRelated ? 'note-side-card-related' : ''} ${
                          d.status === 'superseded' ? 'is-done' : ''
                        }`}
                      >
                        <div className="note-side-card-row">
                          <span className="note-side-card-text note-side-decision-text">
                            {renderInline(d.text)}
                          </span>
                          {onUpdateActiveDecisionStatus ? (
                            <button
                              type="button"
                              className={`status-badge decision-badge-${d.status} note-side-status-btn`}
                              onClick={() => onUpdateActiveDecisionStatus(d, nextStatus)}
                              title={`Decision: ${d.status.toUpperCase()} — click to change`}
                            >
                              {d.status}
                            </button>
                          ) : (
                            <span className={`status-badge decision-badge-${d.status}`}>
                              {d.status}
                            </span>
                          )}
                        </div>
                        {d.rationale && (
                          <span className="note-side-card-rationale">
                            Rationale: {renderInline(d.rationale)}
                          </span>
                        )}
                        {isRelated && (
                          <div className="note-side-related-footer">
                            <span className="note-side-related-tag">
                              <Link2 size={10} />
                              Related
                            </span>
                            <button
                              type="button"
                              className="note-side-source-btn"
                              onClick={() => onOpenNote(d.noteId)}
                              title={`Open "${d.noteTitle}" (${d.noteDate})`}
                            >
                              ↗ {d.noteTitle}
                            </button>
                          </div>
                        )}
                      </div>
                    </React.Fragment>
                  );
                })}
              </>
            )}
          </div>
        )}
      </div>
    </aside>
  );
};
