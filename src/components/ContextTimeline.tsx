import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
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
  Quote,
  RefreshCw,
  Send,
  SlidersHorizontal,
  Sparkles,
  Type,
  User,
  X,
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
  TimelineMatchParams,
  WorkspaceDirectory,
} from '../types';
import {
  askWorkspaceWithAiOrFallback,
  buildLocalTimelineSummary,
  clearCachedTimelineSummaries,
  computeNoteSummarySignature,
  formatAiEngineLabel,
  getCachedTimelineSummary,
  isExternalAiConfigured,
  type SavedNoteSummaryUpdate,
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

const TASK_STATUS_CYCLE: TaskStatus[] = ['todo', 'done'];
const DECISION_STATUS_CYCLE: DecisionStatus[] = ['agreed', 'proposed', 'superseded'];
const TIMELINE_MIN_MATCHES_KEY = 'strata.timelineMinMatches.v1';
const TIMELINE_MATCH_PARAMS_KEY = 'strata.timelineMatchParams.v1';

const DEFAULT_MATCH_PARAMS: TimelineMatchParams = {
  people: true,
  topics: true,
  title: true,
};

function loadTimelineMinMatches(): number {
  try {
    const raw = localStorage.getItem(TIMELINE_MIN_MATCHES_KEY);
    const parsed = raw ? Number.parseInt(raw, 10) : 1;
    return Number.isFinite(parsed) && parsed >= 1 ? Math.min(10, parsed) : 1;
  } catch {
    return 1;
  }
}

function loadTimelineMatchParams(): TimelineMatchParams {
  try {
    const raw = localStorage.getItem(TIMELINE_MATCH_PARAMS_KEY);
    if (!raw) return DEFAULT_MATCH_PARAMS;
    const parsed = JSON.parse(raw) as Partial<TimelineMatchParams>;
    return {
      people: parsed.people !== false,
      topics: parsed.topics !== false,
      title: parsed.title !== false,
    };
  } catch {
    return DEFAULT_MATCH_PARAMS;
  }
}

function countMatchCriteria(match: RelatedNoteMatch): number {
  const { directLink, people, labels, titleTerms } = match.matchedBy;
  return (directLink ? 1 : 0) + people.length + labels.length + titleTerms.length;
}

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
  onSaveNoteSummaries?: (updates: Record<string, SavedNoteSummaryUpdate>) => void;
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
  onSaveNoteSummaries,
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

  const [matchParams, setMatchParams] = useState<TimelineMatchParams>(loadTimelineMatchParams);
  const hasAnyMatchParam = matchParams.people || matchParams.topics || matchParams.title;

  const handleToggleMatchParam = (key: keyof TimelineMatchParams, enabled: boolean) => {
    setMatchParams((prev) => {
      const next = { ...prev, [key]: enabled };
      try {
        localStorage.setItem(TIMELINE_MATCH_PARAMS_KEY, JSON.stringify(next));
      } catch {
        // Ignore storage write errors
      }
      return next;
    });
  };

  const handleEnableAllMatchParams = () => {
    setMatchParams(DEFAULT_MATCH_PARAMS);
    try {
      localStorage.setItem(TIMELINE_MATCH_PARAMS_KEY, JSON.stringify(DEFAULT_MATCH_PARAMS));
    } catch {
      // Ignore storage write errors
    }
  };

  const radar = useMemo(
    () => computeContextRadar(activeNote, allNotes, directory, matchParams),
    [activeNote, allNotes, directory, matchParams]
  );

  const currentItems = useMemo(
    () => parseNoteItems(activeNote, directory.people),
    [activeNote, directory.people]
  );

  const [minMatches, setMinMatches] = useState<number>(loadTimelineMinMatches);

  const handleChangeMinMatches = (nextVal: number) => {
    const clamped = Math.max(1, Math.min(10, Math.round(nextVal)));
    setMinMatches(clamped);
    try {
      localStorage.setItem(TIMELINE_MIN_MATCHES_KEY, String(clamped));
    } catch {
      // Ignore storage write errors
    }
  };

  const activeCreationMs = useMemo(() => getNoteCreationMs(activeNote), [activeNote]);

  const totalRelatedCount = radar.relatedNotes.length;

  const sliderMax = useMemo(() => {
    let maxFound = 0;
    for (const match of radar.relatedNotes) {
      const count = countMatchCriteria(match);
      if (count > maxFound) maxFound = count;
    }
    return Math.min(10, Math.max(3, minMatches, maxFound));
  }, [radar.relatedNotes, minMatches]);

  const timelineEntries = useMemo<TimelineEntryData[]>(() => {
    const sorted = radar.relatedNotes
      .filter((match) => countMatchCriteria(match) >= minMatches)
      .sort((a, b) => getNoteCreationMs(b.note) - getNoteCreationMs(a.note));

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
  }, [radar.relatedNotes, minMatches, activeCreationMs, directory.people]);

  const externalAiEnabled = isExternalAiConfigured(aiConfig);
  const [generatedSummaries, setGeneratedSummaries] = useState<
    Record<string, TimelineNoteSummary>
  >({});
  const [refreshingNoteIds, setRefreshingNoteIds] = useState<Set<string>>(() => new Set());

  const aiConfigKey = `${aiConfig.provider}|${aiConfig.model}|${aiConfig.azureDeployment || ''}|${aiConfig.language || 'en'}|${aiConfig.apiKey.trim() ? '1' : '0'}`;

  // Zero-network resolution: read saved note.aiSummary, fresh cache, manually refreshed state,
  // or instant local summary. Never auto-fires LLM calls while the user is typing.
  const timelineSummaries = useMemo(() => {
    const resolved: Record<string, TimelineNoteSummary> = {};

    for (const entry of timelineEntries) {
      const n = entry.match.note;
      const entryKey = `${n.id}:${n.updatedAt}:${n.body.length}:${aiConfigKey}`;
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

      if (n.aiSummary?.trim()) {
        resolved[n.id] = {
          summary: n.aiSummary.trim(),
          source: n.aiSummarySource || 'ai',
          provider: n.aiSummaryProvider || 'AI Summary',
        };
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

      resolved[n.id] = {
        summary: buildLocalTimelineSummary(n, directory),
        source: 'local',
        provider: 'Local Smart Engine',
      };
    }

    return resolved;
  }, [timelineEntries, generatedSummaries, aiConfig, aiConfigKey, directory]);

  const isAnySummaryLoading = refreshingNoteIds.size > 0;

  const handleRefreshTimelineSummaries = () => {
    if (!externalAiEnabled || isAnySummaryLoading) return;
    const notesToFetch = timelineEntries
      .map((e) => e.match.note)
      .filter((n) => Boolean(n.body.trim()));
    if (notesToFetch.length === 0) return;

    const ids = notesToFetch.map((n) => n.id);
    clearCachedTimelineSummaries(ids);
    setRefreshingNoteIds(new Set(ids));

    void summarizeTimelineNotesWithAiOrFallback(notesToFetch, directory, aiConfig, {
      forceRefresh: true,
    })
      .then((generated) => {
        const toPersist: Record<string, SavedNoteSummaryUpdate> = {};
        for (const n of notesToFetch) {
          const summary = generated[n.id];
          if (summary?.summary.trim() && summary.source === 'ai') {
            toPersist[n.id] = {
              summary: summary.summary.trim(),
              source: summary.source,
              provider: summary.provider,
              signature: summary.signature || computeNoteSummarySignature(n, aiConfig),
            };
          }
        }
        setGeneratedSummaries((prev) => {
          const next = { ...prev };
          for (const n of notesToFetch) {
            const summary = generated[n.id];
            if (summary) {
              const entryKey = `${n.id}:${n.updatedAt}:${n.body.length}:${aiConfigKey}`;
              next[entryKey] = summary;
            }
          }
          return next;
        });
        if (onSaveNoteSummaries && Object.keys(toPersist).length > 0) {
          onSaveNoteSummaries(toPersist);
        }
      })
      .finally(() => {
        setRefreshingNoteIds(new Set());
      });
  };

  const [quoteModalNote, setQuoteModalNote] = useState<Note | null>(null);
  const [selectedQuoteText, setSelectedQuoteText] = useState('');
  const quoteContentRef = useRef<HTMLDivElement | null>(null);

  const readQuoteSelection = useCallback((): string => {
    const container = quoteContentRef.current;
    const sel = window.getSelection();
    if (!container || !sel || sel.isCollapsed || sel.rangeCount === 0) {
      return '';
    }
    const range = sel.getRangeAt(0);
    if (!container.contains(range.commonAncestorContainer)) {
      return '';
    }
    return sel
      .toString()
      .replace(/\r\n?/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }, []);

  const syncQuoteSelection = useCallback(() => {
    setSelectedQuoteText(readQuoteSelection());
  }, [readQuoteSelection]);

  useEffect(() => {
    if (!quoteModalNote) return;
    const onSelectionChange = () => {
      syncQuoteSelection();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setQuoteModalNote(null);
        setSelectedQuoteText('');
      }
    };
    document.addEventListener('selectionchange', onSelectionChange);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('selectionchange', onSelectionChange);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [quoteModalNote, syncQuoteSelection]);

  const handleOpenQuoteModal = (targetNote: Note) => {
    setSelectedQuoteText('');
    setQuoteModalNote(targetNote);
  };

  const handleCloseQuoteModal = () => {
    setQuoteModalNote(null);
    setSelectedQuoteText('');
  };

  const handleInsertFromQuoteModal = () => {
    if (!quoteModalNote) return;
    const liveSelection = readQuoteSelection();
    const quoteText = liveSelection || selectedQuoteText;
    const refTitle = quoteModalNote.title || 'Untitled Note';
    const refDate = quoteModalNote.date;

    if (quoteText) {
      const lines = quoteText
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      if (lines.length <= 1) {
        onInsertIntoActiveNote(`> "${lines[0] || quoteText}" — [[${refTitle}]] (${refDate})`);
      } else {
        const quotedLines = lines.map((l) => `> ${l}`).join('\n');
        onInsertIntoActiveNote(`${quotedLines}\n> — [[${refTitle}]] (${refDate})`);
      }
    } else {
      onInsertIntoActiveNote(`See [[${refTitle}]] (${refDate})`);
    }

    handleCloseQuoteModal();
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
              {totalRelatedCount > 0 && (
                <span
                  className="timeline-count-badge"
                  title={
                    timelineEntries.length < totalRelatedCount
                      ? `Showing ${timelineEntries.length} of ${totalRelatedCount} related notes (${minMatches}+ matches)`
                      : `${timelineEntries.length} related notes`
                  }
                >
                  {timelineEntries.length < totalRelatedCount
                    ? `${timelineEntries.length}/${totalRelatedCount}`
                    : timelineEntries.length}
                </span>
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
            Timeline (
            {timelineEntries.length < totalRelatedCount
              ? `${timelineEntries.length}/${totalRelatedCount}`
              : timelineEntries.length}
            )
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

      {tab === 'timeline' && (
        <div className="timeline-match-filter">
          <div className="timeline-match-filter-top">
            <label htmlFor="timeline-min-matches-slider" className="timeline-match-filter-label">
              <SlidersHorizontal size={11.5} />
              <span>Min matches</span>
            </label>
            <div className="timeline-match-filter-values">
              <span className="timeline-match-filter-pill">
                {minMatches}+ {minMatches === 1 ? 'match' : 'matches'}
              </span>
              {totalRelatedCount > 0 && timelineEntries.length < totalRelatedCount && (
                <span className="timeline-match-filter-shown">
                  {timelineEntries.length}/{totalRelatedCount}
                </span>
              )}
            </div>
          </div>
          <div className="timeline-match-slider-row">
            <span className="timeline-slider-bound">1</span>
            <input
              id="timeline-min-matches-slider"
              type="range"
              className="timeline-match-slider"
              min={1}
              max={sliderMax}
              step={1}
              value={minMatches}
              onChange={(e) => handleChangeMinMatches(Number(e.target.value))}
              aria-label="Minimum number of matches required to show a note on the timeline"
              aria-valuetext={`${minMatches} or more matches`}
            />
            <span className="timeline-slider-bound">{sliderMax}</span>
          </div>
          <div className="timeline-match-params" role="group" aria-label="Match parameters">
            <label
              className={`timeline-param-check ${matchParams.people ? 'is-active' : ''}`}
              title="Match notes sharing @people or participants"
            >
              <input
                type="checkbox"
                checked={matchParams.people}
                onChange={(e) => handleToggleMatchParam('people', e.target.checked)}
              />
              <User size={10.5} />
              <span>People</span>
            </label>
            <label
              className={`timeline-param-check ${matchParams.topics ? 'is-active' : ''}`}
              title="Match notes sharing #topics (hashtags)"
            >
              <input
                type="checkbox"
                checked={matchParams.topics}
                onChange={(e) => handleToggleMatchParam('topics', e.target.checked)}
              />
              <Hash size={10.5} />
              <span>Topics</span>
            </label>
            <label
              className={`timeline-param-check ${matchParams.title ? 'is-active' : ''}`}
              title="Match notes sharing title keywords or [[title]] links"
            >
              <input
                type="checkbox"
                checked={matchParams.title}
                onChange={(e) => handleToggleMatchParam('title', e.target.checked)}
              />
              <Type size={10.5} />
              <span>Title</span>
            </label>
          </div>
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
                !hasAnyMatchParam ? (
                  <div className="timeline-empty-state">
                    <SlidersHorizontal size={18} className="timeline-empty-icon" />
                    <div className="timeline-empty-title">No match parameters selected</div>
                    <p className="timeline-empty-desc">
                      Enable <strong>People</strong>, <strong>Topics</strong>, or{' '}
                      <strong>Title</strong> above to surface related notes on the timeline.
                    </p>
                    <button
                      type="button"
                      className="btn btn-xs btn-soft timeline-empty-reset-btn"
                      onClick={handleEnableAllMatchParams}
                    >
                      Enable all
                    </button>
                  </div>
                ) : totalRelatedCount > 0 ? (
                  <div className="timeline-empty-state">
                    <SlidersHorizontal size={18} className="timeline-empty-icon" />
                    <div className="timeline-empty-title">
                      No notes with {minMatches}+ matches
                    </div>
                    <p className="timeline-empty-desc">
                      {totalRelatedCount} related{' '}
                      {totalRelatedCount === 1 ? 'note is' : 'notes are'} hidden by the minimum
                      match threshold.
                    </p>
                    <button
                      type="button"
                      className="btn btn-xs btn-soft timeline-empty-reset-btn"
                      onClick={() => handleChangeMinMatches(1)}
                    >
                      Show all (1+)
                    </button>
                  </div>
                ) : (
                  <div className="timeline-empty-state">
                    <Clock size={18} className="timeline-empty-icon" />
                    <div className="timeline-empty-title">No related notes on timeline yet</div>
                    <p className="timeline-empty-desc">
                      Add a <strong>#topic</strong>, <strong>@person</strong>,{' '}
                      <strong>title keyword</strong>, or <strong>[[note link]]</strong> — qualifying
                      past notes will flow up to their creation point here.
                    </p>
                  </div>
                )
              ) : (
                <div className="timeline-entries">
                  {timelineEntries.map((entry, idx) => {
                    const { note, matchedBy } = entry.match;
                    const client = note.clientId
                      ? directory.clients.find((c) => c.id === note.clientId)
                      : undefined;
                    const summaryEntry = timelineSummaries[note.id];
                    const isSummarizing = refreshingNoteIds.has(note.id);
                    const summaryText = summaryEntry?.summary ?? '';
                    const isAiBacked = summaryEntry?.source === 'ai';

                    const matchedPeopleLower = new Set(
                      matchedBy.people.map((p) => p.toLowerCase())
                    );
                    const matchedLabelsLower = new Set(
                      matchedBy.labels.map((l) => l.toLowerCase())
                    );
                    const otherPersons = entry.persons.filter(
                      (p) => !matchedPeopleLower.has(p.toLowerCase())
                    );
                    const otherLabels = entry.labels.filter(
                      (l) => !matchedLabelsLower.has(l.toLowerCase())
                    );
                    const directLinkLabel =
                      matchedBy.directLink === 'mutual'
                        ? 'Linked ↔'
                        : matchedBy.directLink === 'outgoing'
                          ? 'Linked in note'
                          : matchedBy.directLink === 'incoming'
                            ? 'Links here'
                            : null;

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

                              {/* Matching criteria responsible for surfacing this note */}
                              <div
                                className="timeline-match-row"
                                aria-label="Matched criteria"
                              >
                                <span
                                  className="timeline-match-label"
                                  title="Criteria connecting this note to the active note"
                                >
                                  Matched
                                </span>
                                {directLinkLabel && (
                                  <span
                                    className="pill pill-link timeline-pill timeline-match-pill"
                                    title={`Matched by direct note link (${directLinkLabel})`}
                                  >
                                    <Link2 size={10} />
                                    <span>{directLinkLabel}</span>
                                  </span>
                                )}
                                {matchedBy.people.map((person) => (
                                  <button
                                    key={`match-p-${person}`}
                                    type="button"
                                    className="pill pill-person timeline-pill timeline-match-pill"
                                    onClick={() => onSelectPerson?.(person)}
                                    title={`Matched by shared person: ${person}`}
                                  >
                                    <User size={10} />
                                    <span>{person}</span>
                                  </button>
                                ))}
                                {matchedBy.labels.map((label) => (
                                  <button
                                    key={`match-l-${label}`}
                                    type="button"
                                    className="pill pill-label timeline-pill timeline-match-pill"
                                    onClick={() => onSelectLabel?.(label)}
                                    title={`Matched by shared topic: #${label}`}
                                  >
                                    <Hash size={10} />
                                    <span>{label}</span>
                                  </button>
                                ))}
                                {matchedBy.titleTerms.map((term) => (
                                  <span
                                    key={`match-t-${term}`}
                                    className="pill pill-title timeline-pill timeline-match-pill"
                                    title={`Matched by shared title keyword: "${term}"`}
                                  >
                                    <Type size={10} />
                                    <span>{term}</span>
                                  </span>
                                ))}
                              </div>

                              {/* Additional non-matching people & labels on this note */}
                              {(otherPersons.length > 0 || otherLabels.length > 0) && (
                                <div
                                  className="timeline-meta-row timeline-meta-secondary"
                                  aria-label="Other people and labels on this note"
                                >
                                  {otherPersons.map((person) => (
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
                                  {otherLabels.map((label) => (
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
                                <div className="timeline-card-actions">
                                  <button
                                    type="button"
                                    className="btn btn-xs"
                                    onClick={() => handleOpenQuoteModal(note)}
                                    title="Select text to quote or insert a [[link]] to this note"
                                  >
                                    <Quote size={11} /> Quote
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

      {quoteModalNote &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="modal-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label={`Quote or link ${quoteModalNote.title || 'Untitled Note'}`}
            onClick={handleCloseQuoteModal}
          >
            <div className="modal-card quote-modal-card" onClick={(e) => e.stopPropagation()}>
              <div className="modal-header">
                <div className="quote-modal-title-group">
                  <Quote size={15} className="quote-modal-icon" />
                  <div className="quote-modal-heading">
                    <span className="quote-modal-title">
                      {quoteModalNote.title || 'Untitled Note'}
                    </span>
                    <span className="quote-modal-date">{quoteModalNote.date}</span>
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-icon btn-ghost"
                  onClick={handleCloseQuoteModal}
                  aria-label="Close quote modal"
                >
                  <X size={15} />
                </button>
              </div>

              <div className="quote-modal-hint">
                Select any text below to quote it with a link, or click <strong>Insert</strong>{' '}
                without selecting to reference the note directly.
              </div>

              <div
                ref={quoteContentRef}
                className="modal-body quote-modal-body"
                onMouseUp={syncQuoteSelection}
                onKeyUp={syncQuoteSelection}
              >
                {quoteModalNote.body.trim() ? (
                  <RichMarkdown
                    markdown={quoteModalNote.body}
                    people={directory.people}
                    clients={directory.clients}
                    notes={allNotes}
                    noteId={quoteModalNote.id}
                  />
                ) : (
                  <p className="quote-modal-empty">
                    This note has no body text yet. Click Insert to add a link reference.
                  </p>
                )}
              </div>

              <div className="modal-footer quote-modal-footer">
                <div className="quote-modal-status">
                  {selectedQuoteText ? (
                    <>
                      <span className="quote-modal-status-badge is-selected">
                        Selected quote + [[{quoteModalNote.title || 'Untitled Note'}]]
                      </span>
                      <button
                        type="button"
                        className="btn btn-xs btn-ghost"
                        onClick={() => {
                          window.getSelection()?.removeAllRanges();
                          setSelectedQuoteText('');
                        }}
                      >
                        Clear
                      </button>
                    </>
                  ) : (
                    <span className="quote-modal-status-badge">
                      No selection — inserts [[{quoteModalNote.title || 'Untitled Note'}]] link
                    </span>
                  )}
                </div>
                <div className="quote-modal-actions">
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={handleCloseQuoteModal}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={handleInsertFromQuoteModal}
                  >
                    <ArrowDownLeft size={13} />
                    <span>Insert</span>
                  </button>
                </div>
              </div>
            </div>
          </div>,
          document.body
        )}
    </aside>
  );
};
