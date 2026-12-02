import React, { useEffect, useMemo, useState } from 'react';
import { Loader2, RefreshCw, Sparkles } from 'lucide-react';
import type { AiConfig, Note, WorkspaceDirectory } from '../types';
import {
  buildLocalTimelineSummary,
  computeNoteSummarySignature,
  getCachedTimelineSummary,
  isExternalAiConfigured,
  type SavedNoteSummaryUpdate,
  summarizeNoteWithAiOrFallback,
  type TimelineNoteSummary,
} from '../utils/aiProvider';
import { isDailyBriefingNote } from '../utils/markdown';

interface NoteSummaryBoxProps {
  note: Note;
  directory: WorkspaceDirectory;
  aiConfig: AiConfig;
  onSaveNoteSummaries?: (updates: Record<string, SavedNoteSummaryUpdate>) => void;
  compact?: boolean;
}

const MIN_BODY_LENGTH_FOR_SUMMARY = 12;

export const NoteSummaryBox: React.FC<NoteSummaryBoxProps> = ({
  note,
  directory,
  aiConfig,
  onSaveNoteSummaries,
  compact = false,
}) => {
  const [loadingKey, setLoadingKey] = useState<string | null>(null);
  const [fallbackByKey, setFallbackByKey] = useState<Record<string, TimelineNoteSummary>>({});

  const isBriefing = isDailyBriefingNote(note);
  const trimmedBody = note.body.trim();
  const externalAiEnabled = isExternalAiConfigured(aiConfig);
  const currentSignature = useMemo(
    () => computeNoteSummarySignature(note, aiConfig),
    [note, aiConfig]
  );
  const requestKey = `${note.id}:${currentSignature}`;

  const savedSummaryText = note.aiSummary?.trim() || '';
  const savedSource: 'ai' | 'local' = note.aiSummarySource || 'ai';
  const savedProvider =
    note.aiSummaryProvider || (savedSource === 'ai' ? 'AI Summary' : 'Local Smart Engine');
  const isSavedFresh = Boolean(savedSummaryText && note.aiSummarySignature === currentSignature);

  const cachedFresh = useMemo(() => {
    if (isBriefing || !trimmedBody) return null;
    return getCachedTimelineSummary(note, aiConfig);
  }, [isBriefing, trimmedBody, note, aiConfig]);

  const localFallbackSummary = useMemo(() => {
    if (isBriefing || trimmedBody.length < MIN_BODY_LENGTH_FOR_SUMMARY) return '';
    if (savedSummaryText || cachedFresh?.summary) return '';
    if (externalAiEnabled) return '';
    return buildLocalTimelineSummary(note, directory);
  }, [
    isBriefing,
    trimmedBody,
    savedSummaryText,
    cachedFresh,
    externalAiEnabled,
    note,
    directory,
  ]);

  // If a fresh cached summary already exists in localStorage (zero network cost) but isn't saved on the Note yet, persist it.
  useEffect(() => {
    if (isBriefing || !onSaveNoteSummaries || !cachedFresh?.summary) return;
    if (isSavedFresh) return;
    if (cachedFresh.source === 'local' && savedSummaryText && savedSource === 'ai') return;

    const timer = window.setTimeout(() => {
      onSaveNoteSummaries({
        [note.id]: {
          summary: cachedFresh.summary,
          source: cachedFresh.source,
          provider: cachedFresh.provider,
          signature: cachedFresh.signature || currentSignature,
        },
      });
    }, 0);

    return () => window.clearTimeout(timer);
  }, [
    isBriefing,
    onSaveNoteSummaries,
    cachedFresh,
    isSavedFresh,
    savedSummaryText,
    savedSource,
    note.id,
    currentSignature,
  ]);

  if (isBriefing) return null;
  if (!savedSummaryText && trimmedBody.length < MIN_BODY_LENGTH_FOR_SUMMARY) return null;

  const isLoading = loadingKey === requestKey;

  const activeSummary: TimelineNoteSummary | null = savedSummaryText
    ? {
        summary: savedSummaryText,
        source: savedSource,
        provider: savedProvider,
      }
    : cachedFresh?.summary
    ? cachedFresh
    : fallbackByKey[requestKey]?.summary
    ? fallbackByKey[requestKey]
    : localFallbackSummary
    ? {
        summary: localFallbackSummary,
        source: 'local',
        provider: 'Local Smart Engine',
      }
    : null;

  const isAiSummary = activeSummary?.source === 'ai';
  const isStale = Boolean(savedSummaryText && externalAiEnabled && !isSavedFresh && !isLoading);

  const handleManualRefresh = () => {
    if (isLoading || !trimmedBody) return;
    setLoadingKey(requestKey);
    void summarizeNoteWithAiOrFallback(note, directory, aiConfig, {
      forceRefresh: true,
    }).then((res) => {
      const sig = res.signature || currentSignature;
      if (res.summary.trim()) {
        if (res.source === 'ai' || !savedSummaryText || savedSource !== 'ai') {
          onSaveNoteSummaries?.({
            [note.id]: {
              summary: res.summary.trim(),
              source: res.source,
              provider: res.provider,
              signature: sig,
            },
          });
        } else {
          setFallbackByKey((prev) => ({ ...prev, [requestKey]: res }));
        }
      }
      setLoadingKey((cur) => (cur === requestKey ? null : cur));
    });
  };

  return (
    <section
      className={[
        'note-summary-box',
        isAiSummary ? 'is-ai' : '',
        compact ? 'is-compact' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      aria-label="Note summary"
    >
      <div className="note-summary-box-header">
        <div className="note-summary-box-title-group">
          <Sparkles size={13} className="note-summary-box-icon" />
          <span className="note-summary-box-label">
            {isAiSummary || (!activeSummary && externalAiEnabled) ? 'AI Summary' : 'Summary'}
          </span>
          {activeSummary?.provider && (
            <span
              className="note-summary-box-provider"
              title={`Generated by ${activeSummary.provider}`}
            >
              {activeSummary.provider}
            </span>
          )}
          {isLoading && (
            <span className="note-summary-box-status">
              <Loader2 size={11} className="spin" />
              {activeSummary ? 'Updating…' : 'Generating…'}
            </span>
          )}
          {isStale && (
            <span
              className="note-summary-box-status is-stale"
              title="Note was edited since this summary was generated — will update when you leave this note or click Refresh"
            >
              Outdated
            </span>
          )}
        </div>

        <button
          type="button"
          className="btn btn-xs btn-ghost note-summary-refresh-btn no-print"
          onClick={handleManualRefresh}
          disabled={isLoading || !trimmedBody}
          title={
            externalAiEnabled
              ? activeSummary
                ? 'Regenerate AI summary now and save to this note'
                : 'Generate AI summary now and save to this note'
              : 'Refresh summary and save to this note'
          }
        >
          <RefreshCw size={11} className={isLoading ? 'spin' : ''} />
          <span>{activeSummary ? 'Refresh' : 'Generate'}</span>
        </button>
      </div>

      {activeSummary ? (
        <p className="note-summary-box-text">{activeSummary.summary}</p>
      ) : isLoading ? (
        <p className="note-summary-box-text is-loading">Generating AI summary…</p>
      ) : (
        <p className="note-summary-box-text is-placeholder">
          Not summarized yet — updates automatically after you leave this note, or click Generate.
        </p>
      )}
    </section>
  );
};
