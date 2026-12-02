import type {
  AiConfig,
  AiOutputLanguage,
  AiPrivacyReport,
  AiStructureProposal,
  DecisionStatus,
  Note,
  NoteScope,
  ParsedDecision,
  ParsedTask,
  TaskPriority,
  WorkspaceDirectory,
} from '../types';
import {
  type AiPrivacySession,
  createAiPrivacySession,
  isAiPseudonymizationEnabled,
  selectRelevantDirectoryForNote,
} from './aiPrivacy';
import { buildDeterministicExecutiveBrief, localAskWorkspace } from './contextEngine';
import {
  detectUnlinkedPeopleInText,
  extractHighlightedPassages,
  extractInlineLabels,
  extractInlineMentions,
  formatPersonMention,
  matchDecisionLine,
  matchTaskLine,
  normalizeLabel,
  normalizeStructuredMarkdown,
  parseNoteItems,
  serializeTaskLine,
  stripMarkdownFormatting,
} from './markdown';

const AI_CONFIG_KEY = 'strata.aiConfig.v1';

export const AI_LANGUAGE_OPTIONS: ReadonlyArray<{
  code: AiOutputLanguage;
  label: string;
  englishName: string;
  locale: string;
}> = [
  { code: 'en', label: 'English (Default)', englishName: 'English', locale: 'en-US' },
  { code: 'de', label: 'Deutsch (German)', englishName: 'German', locale: 'de-DE' },
  { code: 'fr', label: 'Français (French)', englishName: 'French', locale: 'fr-FR' },
  { code: 'es', label: 'Español (Spanish)', englishName: 'Spanish', locale: 'es-ES' },
  { code: 'it', label: 'Italiano (Italian)', englishName: 'Italian', locale: 'it-IT' },
];

export function getEffectiveAiLanguage(config?: Pick<AiConfig, 'language'> | null): AiOutputLanguage {
  const code = config?.language;
  if (code && AI_LANGUAGE_OPTIONS.some((opt) => opt.code === code)) {
    return code;
  }
  return 'en';
}

export function loadAiConfig(): AiConfig {
  try {
    const raw = localStorage.getItem(AI_CONFIG_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as AiConfig;
      return {
        ...parsed,
        pseudonymize: parsed.pseudonymize !== false,
        language: getEffectiveAiLanguage(parsed),
      };
    }
  } catch {
    // Ignore storage read errors
  }
  return {
    provider: 'local',
    apiKey: '',
    model: 'gpt-4o-mini',
    baseUrl: 'https://api.openai.com/v1',
    azureApiVersion: '2024-10-21',
    pseudonymize: true,
    language: 'en',
  };
}

export function saveAiConfig(config: AiConfig): void {
  try {
    localStorage.setItem(AI_CONFIG_KEY, JSON.stringify(config));
  } catch {
    // Ignore storage write errors in sandboxed preview iframes
  }
}

async function sendRawLlmHttpRequest(
  systemPrompt: string,
  userPrompt: string,
  config: AiConfig
): Promise<string> {
  if (config.provider === 'local' || !config.apiKey.trim()) {
    throw new Error('Local deterministic engine active');
  }

  if (config.provider === 'openai') {
    const base = (config.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey.trim()}`,
      },
      body: JSON.stringify({
        model: config.model || 'gpt-4o-mini',
        temperature: 0.2,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }),
    });
    if (!res.ok) throw new Error(`OpenAI gateway error (${res.status})`);
    const data = await res.json();
    return data.choices?.[0]?.message?.content || '';
  }

  if (config.provider === 'azure') {
    const endpoint = (config.baseUrl || '').replace(/\/+$/, '');
    const deployment = config.azureDeployment || config.model;
    const apiVer = config.azureApiVersion || '2024-10-21';
    const url = `${endpoint}/openai/deployments/${deployment}/chat/completions?api-version=${apiVer}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'api-key': config.apiKey.trim(),
      },
      body: JSON.stringify({
        temperature: 0.2,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }),
    });
    if (!res.ok) throw new Error(`Azure OpenAI error (${res.status})`);
    const data = await res.json();
    return data.choices?.[0]?.message?.content || '';
  }

  if (config.provider === 'gemini') {
    const model = config.model || 'gemini-2.5-flash';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(
      config.apiKey.trim()
    )}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        generationConfig: { temperature: 0.2 },
      }),
    });
    if (!res.ok) throw new Error(`Gemini API error (${res.status})`);
    const data = await res.json();
    return data.candidates?.[0]?.content?.parts?.[0]?.text || '';
  }

  if (config.provider === 'anthropic') {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': config.apiKey.trim(),
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify({
        model: config.model || 'claude-3-5-haiku-latest',
        max_tokens: 2048,
        system: systemPrompt,
        messages: [{ role: 'user', content: userPrompt }],
      }),
    });
    if (!res.ok) throw new Error(`Anthropic API error (${res.status})`);
    const data = await res.json();
    return data.content?.[0]?.text || '';
  }

  throw new Error('Unsupported AI provider');
}

const HIGHLIGHT_PRIORITY_SYSTEM_INSTRUCTION =
  'PRIORITY SIGNAL — HIGHLIGHTED TEXT: Text wrapped in ==double equals== (or listed under "User-Highlighted Key Points") was explicitly highlighted in yellow by the user as higher-importance content than regular unhighlighted text. Always weight highlighted passages above regular text when summarizing, answering questions, synthesizing briefings, or prioritizing tasks and decisions. When outputting a restructured note body, preserve the user\'s ==...== highlight markers in place and do not copy any "User-Highlighted Key Points" prompt header into the note body.';

/**
 * Formats a note body for AI prompts so yellow-highlighted passages (`==...==`) are
 * always surfaced at the top and never silently dropped when long notes are truncated.
 */
export function formatNoteBodyForAi(body: string, maxChars?: number): string {
  const trimmed = (body || '').trim();
  if (!trimmed) return '';

  const highlights = extractHighlightedPassages(trimmed);
  const slicedBody =
    typeof maxChars === 'number' && maxChars > 0 && trimmed.length > maxChars
      ? `${trimmed.slice(0, maxChars).trimEnd()}…`
      : trimmed;

  if (highlights.length === 0) {
    return slicedBody;
  }

  const highlightHeader = `User-Highlighted Key Points (Higher Importance): ${highlights
    .slice(0, 8)
    .map((h) => `==${h}==`)
    .join(' | ')}`;
  return `${highlightHeader}\n${slicedBody}`;
}

export interface LlmPrivacyCallOptions {
  directory?: WorkspaceDirectory;
  notes?: Note[];
  skipAutoRehydrate?: boolean;
}

export async function callConfiguredLlmDetailed(
  systemPrompt: string,
  userPrompt: string,
  config: AiConfig,
  privacyOptions?: LlmPrivacyCallOptions
): Promise<{
  text: string;
  rawText: string;
  privacyReport: AiPrivacyReport;
  session: AiPrivacySession;
}> {
  if (config.provider === 'local' || !config.apiKey.trim()) {
    throw new Error('Local deterministic engine active');
  }

  const effectiveSystemPrompt = systemPrompt.includes('==double equals==')
    ? systemPrompt
    : `${systemPrompt.trim()}\n\n${HIGHLIGHT_PRIORITY_SYSTEM_INSTRUCTION}`;

  // Fail-closed: if pseudonymization is enabled and scrubbing throws, never send raw text externally
  const session = createAiPrivacySession({
    directory: privacyOptions?.directory,
    notes: privacyOptions?.notes,
    enabled: isAiPseudonymizationEnabled(config),
  });
  const scrubbed = session.scrubPrompts(effectiveSystemPrompt, userPrompt);

  const rawText = await sendRawLlmHttpRequest(
    scrubbed.systemPrompt,
    scrubbed.userPrompt,
    config
  );
  const text = privacyOptions?.skipAutoRehydrate ? rawText : session.rehydrateText(rawText);

  return {
    text,
    rawText,
    privacyReport: scrubbed.report,
    session,
  };
}

export async function callConfiguredLlm(
  systemPrompt: string,
  userPrompt: string,
  config: AiConfig,
  privacyOptions?: LlmPrivacyCallOptions
): Promise<string> {
  const res = await callConfiguredLlmDetailed(systemPrompt, userPrompt, config, privacyOptions);
  return res.text;
}

function inferRelativeDueDate(line: string, baseDateStr: string): string | null {
  const iso = line.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (iso) return iso[1];

  const base = new Date(`${baseDateStr}T12:00:00`);
  if (Number.isNaN(base.getTime())) return null;

  const lower = line.toLowerCase();
  if (/\btomorrow\b/.test(lower)) {
    base.setDate(base.getDate() + 1);
    return base.toISOString().slice(0, 10);
  }
  if (/\bnext week\b/.test(lower)) {
    base.setDate(base.getDate() + 7);
    return base.toISOString().slice(0, 10);
  }
  const dayNames = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  for (let d = 0; d < dayNames.length; d++) {
    if (new RegExp(`\\bby\\s+${dayNames[d]}\\b`, 'i').test(lower)) {
      const diff = (d + 7 - base.getDay()) % 7 || 7;
      base.setDate(base.getDate() + diff);
      return base.toISOString().slice(0, 10);
    }
  }
  return null;
}

/**
 * Local Smart Deterministic Structuring & Entity Extractor (runs in <5ms with zero network calls).
 */
export function buildLocalStructureProposal(note: Note, directory: WorkspaceDirectory): AiStructureProposal {
  const fullText = `${note.title}\n${note.body}`;
  const lowerFull = fullText.toLowerCase();

  // 1. Infer People (existing @mentions + natural unlinked names)
  const mentioned = extractInlineMentions(note.body, directory.people);
  const unlinked = detectUnlinkedPeopleInText(note.body, directory.people).map((p) => p.name);
  const allDetectedPeople = Array.from(new Set([...note.participants, ...mentioned, ...unlinked]));

  // 2. Infer Client & Project
  let suggestedClientId = note.clientId;
  let suggestedScope: NoteScope = note.scope;
  if (!suggestedClientId) {
    for (const c of directory.clients) {
      if (lowerFull.includes(c.name.toLowerCase())) {
        suggestedClientId = c.id;
        suggestedScope = 'client';
        break;
      }
    }
  }
  if (!suggestedClientId) {
    for (const pName of allDetectedPeople) {
      const person = directory.people.find((x) => x.name.toLowerCase() === pName.toLowerCase());
      if (person?.clientId) {
        suggestedClientId = person.clientId;
        suggestedScope = 'client';
        break;
      }
    }
  }

  let suggestedProjectId = note.projectId;
  if (!suggestedProjectId) {
    for (const proj of directory.projects) {
      if (lowerFull.includes(proj.name.toLowerCase())) {
        suggestedProjectId = proj.id;
        suggestedScope = proj.scope;
        if (proj.clientId) suggestedClientId = proj.clientId;
        break;
      }
    }
  }

  // 3. Infer Labels from inline #tags + keyword vocabulary
  const labelHints: Record<string, string[]> = {
    security: ['sso', 'saml', 'okta', 'auth', 'security', 'encryption', 'soc2', 'audit'],
    pricing: ['budget', 'pricing', 'cost', 'quote', 'sow', 'contract', 'discount', 'invoice'],
    architecture: ['api', 'schema', 'migration', 'cloud', 'architecture', 'database', 'latency'],
    roadmap: ['roadmap', 'q1', 'q2', 'q3', 'q4', 'milestone', 'launch', 'timeline', 'cutover'],
    risk: ['blocker', 'risk', 'delay', 'escalation', 'dependency'],
  };

  const labelSet = new Set<string>([...note.labels.map(normalizeLabel), ...extractInlineLabels(note.body)]);
  for (const [label, keywords] of Object.entries(labelHints)) {
    if (keywords.some((kw) => new RegExp(`\\b${kw}\\b`, 'i').test(lowerFull))) {
      labelSet.add(label);
    }
  }

  // 4. Extract implicit Tasks and Decisions from prose lines
  const rawLines = note.body.replace(/\r\n?/g, '\n').split('\n');
  const extractedTasks: AiStructureProposal['extractedTasks'] = [];
  const extractedDecisions: AiStructureProposal['extractedDecisions'] = [];
  const discussionLines: string[] = [];

  for (const line of rawLines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Skip already structured tasks/decisions when scanning for *new* implicit ones, but preserve in restructured
    if (matchTaskLine(trimmed) || matchDecisionLine(trimmed)) {
      continue;
    }

    // Preserve standalone Markdown image blocks untouched
    if (/^!\[[^\]]*\]\([^)]+\)$/.test(trimmed)) {
      discussionLines.push(trimmed);
      continue;
    }

    const strippedBullet = trimmed.replace(/^(?:[-*+•]\s+)+/, '');

    // Implicit Decision patterns (English & German)
    const decPattern =
      /^(?:decision|decided|agreed|we agreed|proposal|proposed|entscheid|entscheidung|entschieden|beschlossen|vereinbart|vorschlag|vorgeschlagen)\s*[:\-—]?\s*(.+)$/i;
    const inlineDecMatch =
      strippedBullet.match(decPattern) ||
      (/\b(?:we agreed to|decided to|approved moving to|will standardize on|kann weggelassen werden|wird weggelassen|wurde beschlossen)\b/i.test(
        strippedBullet
      )
        ? [strippedBullet, strippedBullet]
        : null);

    if (inlineDecMatch) {
      const status: DecisionStatus = /\b(?:propos|vorschlag|vorgeschlagen|kann\s+\w+\s+werden)\b/i.test(strippedBullet)
        ? 'proposed'
        : 'agreed';
      let statement = inlineDecMatch[1].trim();
      for (const p of directory.people) {
        const esc = p.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        statement = statement.replace(new RegExp(`(?<!@\\[?)\\b${esc}\\b`, 'gi'), formatPersonMention(p.name));
      }
      const stakeholders = extractInlineMentions(statement, directory.people);
      extractedDecisions.push({
        text: statement,
        status,
        stakeholders,
        rationale: null,
        labels: extractInlineLabels(statement),
      });
      continue;
    }

    // Implicit Task patterns (English & German)
    const taskPrefix =
      /^(?:todo|action|action item|next step|follow[- ]?up|aufgabe|pendent|pendenz)\s*[:\-—]?\s*(.+)$/i;
    const personWillPattern = directory.people.find((p) => {
      const first = p.name.split(/\s+/)[0];
      return new RegExp(`\\b(?:${p.name}|${first})\\s+(?:will|to|needs to|going to|wird|muss|soll)\\s+`, 'i').test(
        strippedBullet
      );
    });

    const prefMatch = strippedBullet.match(taskPrefix);
    if (
      prefMatch ||
      personWillPattern ||
      /\b(?:need to send|follow up with|schedule a|share revised|beschaffen|abklären|einholen)\b/i.test(strippedBullet)
    ) {
      const rawTaskText = (prefMatch ? prefMatch[1] : strippedBullet).trim();
      const mentions = extractInlineMentions(rawTaskText, directory.people);
      const owner = mentions[0] || personWillPattern?.name || null;
      const dueDate = inferRelativeDueDate(rawTaskText, note.date);
      const priority: TaskPriority | null =
        /\b(?:urgent|asap|critical|high priority|blocker|dringend)\b/i.test(rawTaskText) ||
        extractHighlightedPassages(rawTaskText).length > 0
          ? 'high'
          : null;

      extractedTasks.push({
        text: rawTaskText,
        owner,
        dueDate,
        priority,
        labels: extractInlineLabels(rawTaskText),
      });
      continue;
    }

    // Link natural person names inside discussion bullets
    let enrichedLine = strippedBullet;
    for (const p of directory.people) {
      const esc = p.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      enrichedLine = enrichedLine.replace(new RegExp(`(?<!@\\[?)\\b${esc}\\b`, 'g'), formatPersonMention(p.name));
    }
    const isStandaloneBoldHeading = /^\*\*[^*\n]+\*\*:?$/.test(trimmed);
    if (trimmed.startsWith('#') || isStandaloneBoldHeading) {
      discussionLines.push(enrichedLine);
    } else {
      discussionLines.push(`- ${enrichedLine}`);
    }
  }

  // 5. Infer crisp Title if blank/untitled
  let suggestedTitle = note.title.trim();
  if (!suggestedTitle || /^untitled/i.test(suggestedTitle)) {
    const clientName = directory.clients.find((c) => c.id === suggestedClientId)?.name;
    const projName = directory.projects.find((p) => p.id === suggestedProjectId)?.name;
    const firstHighlight = extractHighlightedPassages(note.body)
      .map((h) => stripMarkdownFormatting(h))
      .find(Boolean);
    const firstTextLine = discussionLines.find((l) => !/^!\[[^\]]*\]\([^)]+\)$/.test(l.trim()));
    if (clientName && projName) {
      suggestedTitle = `${clientName} — ${projName} Sync`;
    } else if (clientName) {
      suggestedTitle = `${clientName} — Working Session`;
    } else if (firstHighlight) {
      suggestedTitle = firstHighlight.slice(0, 56);
    } else if (firstTextLine) {
      suggestedTitle = firstTextLine.replace(/^[-*#\s]+/, '').slice(0, 56);
    } else {
      suggestedTitle = `Working Note (${note.date})`;
    }
  }

  // 6. Compose clean Restructured Markdown Body
  const existingTaskLines = rawLines
    .map((l) => matchTaskLine(l))
    .filter((m): m is NonNullable<typeof m> => Boolean(m && m.text))
    .map((m) => `- [${m.statusChar}] ${m.text}`);
  const existingDecisionLines = rawLines
    .map((l) => matchDecisionLine(l))
    .filter((m): m is NonNullable<typeof m> => Boolean(m && m.text))
    .map((m) => `- [D:${m.status}] ${m.text}`);

  const sections: string[] = [];
  if (discussionLines.length > 0) {
    const hasHeading = discussionLines.some((l) => l.startsWith('#') || /^\*\*[^*]+\*\*$/.test(l));
    if (!hasHeading) sections.push('## Discussion & Context');
    sections.push(...discussionLines);
  }

  const allDecLines = [
    ...existingDecisionLines,
    ...extractedDecisions.map((d) => `- [D:${d.status}] ${d.text}`),
  ];
  if (allDecLines.length > 0) {
    sections.push('', '## Decisions', ...allDecLines);
  }

  const allTaskLines = [
    ...existingTaskLines,
    ...extractedTasks.map((t) =>
      serializeTaskLine({
        status: 'todo',
        text: t.text,
        owner: t.owner,
        dueDate: t.dueDate,
        priority: t.priority,
        labels: t.labels,
      })
    ),
  ];
  if (allTaskLines.length > 0) {
    sections.push('', '## Action Items', ...allTaskLines);
  }

  return {
    suggestedTitle,
    suggestedScope,
    suggestedClientId,
    suggestedProjectId,
    suggestedParticipants: allDetectedPeople.slice(0, 8),
    suggestedLabels: Array.from(labelSet).filter(Boolean),
    extractedTasks,
    extractedDecisions,
    restructuredBody: normalizeStructuredMarkdown(sections.join('\n').trim() || note.body),
    usedProvider: 'Local Smart Engine (Zero-Network)',
  };
}

export interface AiActivitySnapshot {
  activeCount: number;
  isBusy: boolean;
  label: string | null;
  providerLabel: string | null;
}

export function formatAiEngineLabel(config: AiConfig): string {
  if (config.provider === 'local' || !config.apiKey.trim()) {
    return 'Local Smart Engine';
  }
  if (config.provider === 'azure') {
    return `AZURE (${config.azureDeployment || config.model || 'gpt-4o'})`;
  }
  return `${config.provider.toUpperCase()} (${config.model})`;
}

let nextRequestId = 1;
const activeAiRequests = new Map<number, { label: string; providerLabel: string }>();
const aiListeners = new Set<() => void>();
let currentAiSnapshot: AiActivitySnapshot = {
  activeCount: 0,
  isBusy: false,
  label: null,
  providerLabel: null,
};

function emitAiActivity(): void {
  const entries = Array.from(activeAiRequests.values());
  const latest = entries[entries.length - 1] || null;
  currentAiSnapshot = {
    activeCount: entries.length,
    isBusy: entries.length > 0,
    label: latest ? latest.label : null,
    providerLabel: latest ? latest.providerLabel : null,
  };
  for (const listener of aiListeners) {
    listener();
  }
}

export function subscribeAiActivity(listener: () => void): () => void {
  aiListeners.add(listener);
  return () => {
    aiListeners.delete(listener);
  };
}

export function getAiActivitySnapshot(): AiActivitySnapshot {
  return currentAiSnapshot;
}

export async function withAiActivity<T>(
  label: string,
  config: AiConfig,
  fn: () => Promise<T>
): Promise<T> {
  const reqId = nextRequestId++;
  const providerLabel = formatAiEngineLabel(config);
  activeAiRequests.set(reqId, { label, providerLabel });
  emitAiActivity();

  const isOfflineEngine = config.provider === 'local' || !config.apiKey.trim();
  try {
    if (isOfflineEngine) {
      await new Promise<void>((resolve) => setTimeout(resolve, 240));
    }
    return await fn();
  } finally {
    activeAiRequests.delete(reqId);
    emitAiActivity();
  }
}

export async function generateStructureProposal(
  note: Note,
  directory: WorkspaceDirectory,
  config: AiConfig
): Promise<AiStructureProposal> {
  return withAiActivity('AI: Structuring note…', config, async () => {
    const localProposal = buildLocalStructureProposal(note, directory);
    if (config.provider === 'local' || !config.apiKey.trim()) {
      return localProposal;
    }

    try {
      const hintDir = isAiPseudonymizationEnabled(config)
        ? selectRelevantDirectoryForNote(note, directory)
        : directory;

      const formatProjectHint = (p: WorkspaceDirectory['projects'][number]) => {
        const clientName = p.clientId
          ? directory.clients.find((c) => c.id === p.clientId)?.name
          : null;
        return clientName ? `${p.name} (Client: ${clientName})` : p.name;
      };

      const formatPersonHint = (p: WorkspaceDirectory['people'][number]) => {
        const clientName = p.clientId
          ? directory.clients.find((c) => c.id === p.clientId)?.name
          : null;
        const meta = [p.role, clientName ? `Client: ${clientName}` : null].filter(Boolean).join(', ');
        return meta ? `${p.name} (${meta})` : p.name;
      };

      const highlightedPassages = extractHighlightedPassages(note.body);
      const highlightMetaLine =
        highlightedPassages.length > 0
          ? `User-Highlighted Key Points (Higher Importance): ${highlightedPassages
              .slice(0, 8)
              .map((h) => `==${h}==`)
              .join(' | ')}\n`
          : '';

      const systemPrompt = `You are an executive note-structuring assistant. Return STRICT JSON matching this schema:
{
  "suggestedTitle": "string",
  "clientName": "string or null",
  "projectName": "string or null",
  "suggestedParticipants": ["Full Name"],
  "suggestedLabels": ["lowercase-tag"],
  "extractedTasks": [{"text": "string", "owner": "Full Name or null", "dueDate": "YYYY-MM-DD or null", "priority": "high|medium|low|null", "labels": []}],
  "extractedDecisions": [{"text": "string", "status": "agreed|proposed|superseded", "stakeholders": ["Full Name"], "rationale": "string or null", "labels": []}],
  "restructuredBody": "Clean markdown using @[Full Name] for people, #tag for labels, ==highlighted text== to preserve any user yellow highlights, '- [ ] Task @[Owner] due:YYYY-MM-DD' for tasks, and '- [D:agreed] Decision' or '- [D:proposed] Decision' for decisions. IMPORTANT: Every task and decision line MUST start at the beginning of a line with a single '- [ ] ' or '- [D:...] ' prefix (never double-bullet like '- - [ ]' or '• - [D:...]')."
}
Preserve the original language, factual precision, and any ==highlighted text== markers in the note.`;

      const userPrompt = `Known Clients: ${hintDir.clients.map((c) => c.name).join(', ') || 'None'}
Known Projects: ${hintDir.projects.map(formatProjectHint).join(', ') || 'None'}
Known People: ${hintDir.people.map(formatPersonHint).join(', ') || 'None'}
Note Date: ${note.date}
Current Title: ${note.title}
${highlightMetaLine}Current Body:
${note.body}`;

      const llmRes = await callConfiguredLlmDetailed(systemPrompt, userPrompt, config, {
        directory,
        notes: [note],
        skipAutoRehydrate: true,
      });

      const jsonMatch = llmRes.rawText.match(/\{[\s\S]*\}/);
      if (!jsonMatch) return { ...localProposal, privacyReport: llmRes.privacyReport };
      const rawParsed = JSON.parse(jsonMatch[0]);
      const parsed = llmRes.session.rehydrateValue(rawParsed);

      const matchedClient = parsed.clientName
        ? directory.clients.find((c) => c.name.toLowerCase() === String(parsed.clientName).toLowerCase())
        : null;
      const matchedProj = parsed.projectName
        ? directory.projects.find((p) => p.name.toLowerCase() === String(parsed.projectName).toLowerCase())
        : null;

      return {
        suggestedTitle: parsed.suggestedTitle || localProposal.suggestedTitle,
        suggestedScope: matchedClient ? 'client' : matchedProj ? matchedProj.scope : localProposal.suggestedScope,
        suggestedClientId: matchedClient?.id ?? localProposal.suggestedClientId,
        suggestedProjectId: matchedProj?.id ?? localProposal.suggestedProjectId,
        suggestedParticipants: Array.isArray(parsed.suggestedParticipants)
          ? parsed.suggestedParticipants
          : localProposal.suggestedParticipants,
        suggestedLabels: Array.isArray(parsed.suggestedLabels)
          ? parsed.suggestedLabels.map(normalizeLabel).filter(Boolean)
          : localProposal.suggestedLabels,
        extractedTasks: Array.isArray(parsed.extractedTasks) ? parsed.extractedTasks : localProposal.extractedTasks,
        extractedDecisions: Array.isArray(parsed.extractedDecisions)
          ? parsed.extractedDecisions
          : localProposal.extractedDecisions,
        restructuredBody: normalizeStructuredMarkdown(
          unwrapOuterMarkdownFence(parsed.restructuredBody || localProposal.restructuredBody)
        ),
        usedProvider: formatAiEngineLabel(config),
        privacyReport: llmRes.privacyReport,
      };
    } catch {
      return localProposal;
    }
  });
}

export function unwrapOuterMarkdownFence(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:markdown|md)?\s*\r?\n([\s\S]*?)\r?\n```$/i);
  return match ? match[1].trim() : trimmed;
}

export async function askWorkspaceWithAiOrFallback(
  question: string,
  allNotes: Note[],
  directory: WorkspaceDirectory,
  config: AiConfig
): Promise<{
  answerMarkdown: string;
  citedNotes: Note[];
  usedProvider: string;
  privacyReport?: AiPrivacyReport;
}> {
  return withAiActivity('AI: Answering query…', config, async () => {
    const localResult = localAskWorkspace(question, allNotes, directory);
    if (config.provider === 'local' || !config.apiKey.trim() || localResult.citedNotes.length === 0) {
      return { ...localResult, usedProvider: 'Local Context Index' };
    }

    try {
      const contextDump = localResult.citedNotes
        .map(
          (n) =>
            `--- NOTE: [[${n.title || 'Untitled Note'}]] (Topic: ${n.title || 'Untitled Note'}, Date: ${n.date}) ---\n${formatNoteBodyForAi(n.body)}`
        )
        .join('\n\n');

      const llmRes = await callConfiguredLlmDetailed(
        'Answer concisely using ONLY the provided notes. Cite source notes inline using [[Exact Note Title]]. Highlight relevant decisions and open tasks.',
        `Question: ${question}\n\nNotes:\n${contextDump}`,
        config,
        {
          directory,
          notes: allNotes,
        }
      );

      const cleanedAnswer = unwrapOuterMarkdownFence(llmRes.text);

      return {
        answerMarkdown: cleanedAnswer || localResult.answerMarkdown,
        citedNotes: localResult.citedNotes,
        usedProvider: formatAiEngineLabel(config),
        privacyReport: llmRes.privacyReport,
      };
    } catch {
      return { ...localResult, usedProvider: 'Local Context Index (Fallback)' };
    }
  });
}

export async function generateExecutiveBriefWithAiOrFallback(params: {
  heading: string;
  notes: Note[];
  tasks: ParsedTask[];
  decisions: ParsedDecision[];
  directory?: WorkspaceDirectory;
  config: AiConfig;
}): Promise<{
  markdown: string;
  usedProvider: string;
  privacyReport?: AiPrivacyReport;
}> {
  return withAiActivity('AI: Synthesizing brief…', params.config, async () => {
    const fallback = buildDeterministicExecutiveBrief(params);
    if (params.config.provider === 'local' || !params.config.apiKey.trim()) {
      return { markdown: fallback, usedProvider: 'Local Structured Synthesizer' };
    }

    try {
      const context = params.notes
        .slice(0, 10)
        .map(
          (n) =>
            `[[${n.title || 'Untitled Note'}]] (Topic: ${n.title || 'Untitled Note'}, ${n.date}):\n${formatNoteBodyForAi(n.body, 1200)}`
        )
        .join('\n\n');

      const llmRes = await callConfiguredLlmDetailed(
        'Write a crisp, high-signal executive status report in Markdown with sections for Executive Summary, Key Decisions, Open Action Items (with @owners & due dates), and Risks/Dependencies. Cite notes using [[Note Title]].',
        `Report Topic: ${params.heading}\n\nSource Notes:\n${context}`,
        params.config,
        {
          directory: params.directory,
          notes: params.notes,
        }
      );
      const cleanedMd = unwrapOuterMarkdownFence(llmRes.text);
      return {
        markdown: cleanedMd || fallback,
        usedProvider: formatAiEngineLabel(params.config),
        privacyReport: llmRes.privacyReport,
      };
    } catch {
      return { markdown: fallback, usedProvider: 'Local Structured Synthesizer (Fallback)' };
    }
  });
}

const TIMELINE_SUMMARY_CACHE_KEY = 'strata.timelineNoteSummaries.v2';
const TIMELINE_SUMMARY_CACHE_MAX_ENTRIES = 250;

export interface TimelineNoteSummary {
  summary: string;
  source: 'ai' | 'local';
  provider: string;
  signature?: string;
}

export interface SavedNoteSummaryUpdate {
  summary: string;
  source: 'ai' | 'local';
  provider: string;
  signature: string;
}

interface CachedTimelineSummaryEntry extends TimelineNoteSummary {
  signature: string;
  updatedAt: number;
}

let timelineSummaryCacheMem: Record<string, CachedTimelineSummaryEntry> | null = null;
const inFlightTimelineSummaries = new Map<string, Promise<TimelineNoteSummary>>();

export function isExternalAiConfigured(config: AiConfig): boolean {
  return config.provider !== 'local' && Boolean(config.apiKey.trim());
}

function hashStringFnv1a(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

export function computeNoteSummarySignature(note: Note, config: AiConfig): string {
  const language = getEffectiveAiLanguage(config);
  const engineKey = isExternalAiConfigured(config)
    ? `${config.provider}:${config.azureDeployment || config.model || ''}`
    : 'local';
  const contentHash = hashStringFnv1a(`${note.title.trim()}\n${note.body.trim()}`);
  return `${engineKey}|${language}|${contentHash}`;
}

function loadTimelineSummaryCache(): Record<string, CachedTimelineSummaryEntry> {
  if (timelineSummaryCacheMem) return timelineSummaryCacheMem;
  try {
    const raw = localStorage.getItem(TIMELINE_SUMMARY_CACHE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, CachedTimelineSummaryEntry>;
      if (parsed && typeof parsed === 'object') {
        timelineSummaryCacheMem = parsed;
        return timelineSummaryCacheMem;
      }
    }
  } catch {
    // Ignore storage read errors
  }
  timelineSummaryCacheMem = {};
  return timelineSummaryCacheMem;
}

function persistTimelineSummaryCache(): void {
  const cache = loadTimelineSummaryCache();
  const keys = Object.keys(cache);
  if (keys.length > TIMELINE_SUMMARY_CACHE_MAX_ENTRIES) {
    keys
      .sort((a, b) => (cache[b]?.updatedAt || 0) - (cache[a]?.updatedAt || 0))
      .slice(TIMELINE_SUMMARY_CACHE_MAX_ENTRIES)
      .forEach((oldKey) => {
        delete cache[oldKey];
      });
  }
  try {
    localStorage.setItem(TIMELINE_SUMMARY_CACHE_KEY, JSON.stringify(cache));
  } catch {
    // Ignore storage quota or sandbox errors
  }
}

export function getCachedTimelineSummary(
  note: Note,
  config: AiConfig
): TimelineNoteSummary | null {
  const sig = computeNoteSummarySignature(note, config);

  if (note.aiSummary?.trim() && note.aiSummarySignature === sig) {
    return {
      summary: note.aiSummary.trim(),
      source: note.aiSummarySource || 'ai',
      provider: note.aiSummaryProvider || 'AI Summary',
      signature: sig,
    };
  }

  const cache = loadTimelineSummaryCache();
  const entry = cache[note.id];
  if (!entry) return null;
  if (entry.signature !== sig) return null;
  return {
    summary: entry.summary,
    source: entry.source,
    provider: entry.provider,
    signature: entry.signature,
  };
}

export function clearCachedTimelineSummaries(noteIds: string[]): void {
  if (noteIds.length === 0) return;
  const cache = loadTimelineSummaryCache();
  let changed = false;
  for (const id of noteIds) {
    if (cache[id]) {
      delete cache[id];
      changed = true;
    }
  }
  if (changed) {
    persistTimelineSummaryCache();
  }
}

function truncateAtWordBoundary(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const sliced = clean.slice(0, maxLen - 1);
  const lastSpace = sliced.lastIndexOf(' ');
  const cut = lastSpace >= Math.floor(maxLen * 0.6) ? sliced.slice(0, lastSpace) : sliced;
  return `${cut.replace(/[,;:\-–—]+$/, '').trim()}…`;
}

function cleanProseForSummary(raw: string): string {
  return stripMarkdownFormatting(
    raw
      .replace(/!\[([^\]]*)\]\([^)]+\)/g, '')
      .replace(/\[([^\]]+)\]\((?:https?:\/\/|mailto:|assets\/|\.?\.?\/)[^)]+\)/gi, '$1')
      .replace(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g, '$1')
      .replace(/@\[([^\]]+)\]/g, '@$1')
      .replace(/\bdue:\d{4}-\d{2}-\d{2}\b/gi, '')
      .replace(/(?:^|\s)!(?:high|medium|med|low)\b/gi, '')
  )
    .replace(/\s+/g, ' ')
    .trim();
}

function ensureSentenceEnding(text: string): string {
  const t = text.trim();
  if (!t) return '';
  return /[.!?…]$/.test(t) ? t : `${t}.`;
}

/**
 * Instant, deterministic short summary for a referenced note on the Timeline (zero-network fallback).
 */
export function buildLocalTimelineSummary(
  note: Note,
  directory: WorkspaceDirectory
): string {
  const body = (note.body || '').trim();
  if (!body) return '';

  const parsed = parseNoteItems(note, directory.people);
  const highlightedPassages = extractHighlightedPassages(body)
    .map((h) => cleanProseForSummary(h))
    .filter((h) => h.length >= 4);

  const discussionLines: string[] = [];

  for (const rawLine of body.replace(/\r\n?/g, '\n').split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) continue;
    if (/^#{1,6}\s+/.test(trimmed)) continue;
    if (/^!\[[^\]]*\]\([^)]+\)$/.test(trimmed)) continue;
    if (matchTaskLine(trimmed) || matchDecisionLine(trimmed)) continue;
    if (/^>\s*(?:Rationale|Begründung|Reason)\s*:/i.test(trimmed)) continue;

    const stripped = cleanProseForSummary(
      trimmed.replace(/^(?:[-*+•>]+|\d+[.)])\s+/, '')
    );
    if (stripped.length >= 10) {
      discussionLines.push(stripped);
    }
  }

  const parts: string[] = [];
  if (highlightedPassages.length > 0) {
    parts.push(ensureSentenceEnding(truncateAtWordBoundary(highlightedPassages[0], 118)));
    if (parts[0].length < 85 && highlightedPassages.length > 1) {
      parts.push(ensureSentenceEnding(truncateAtWordBoundary(highlightedPassages[1], 80)));
    }
  } else if (discussionLines.length > 0) {
    parts.push(ensureSentenceEnding(truncateAtWordBoundary(discussionLines[0], 118)));
    if (
      parts[0].length < 85 &&
      discussionLines.length > 1 &&
      parsed.decisions.length === 0
    ) {
      parts.push(ensureSentenceEnding(truncateAtWordBoundary(discussionLines[1], 80)));
    }
  }

  const activeDecisions = parsed.decisions.filter((d) => d.status !== 'superseded');
  if (activeDecisions.length > 0) {
    const topDec = cleanProseForSummary(activeDecisions[0].text);
    if (topDec) {
      const prefix = activeDecisions[0].status === 'proposed' ? 'Proposed' : 'Decided';
      parts.push(
        ensureSentenceEnding(`${prefix}: ${truncateAtWordBoundary(topDec, 92)}`)
      );
    }
  }

  const openTasks = parsed.tasks.filter((t) => t.status !== 'done');
  if (parts.length === 0 && openTasks.length > 0) {
    const firstTask = cleanProseForSummary(openTasks[0].text);
    if (firstTask) {
      const suffix =
        openTasks.length > 1 ? ` (+${openTasks.length - 1} more open)` : '';
      parts.push(
        `${truncateAtWordBoundary(firstTask, 120)}${suffix}`
      );
    }
  } else if (openTasks.length > 0 && parts.join(' ').length < 135) {
    parts.push(
      `${openTasks.length} open ${openTasks.length === 1 ? 'task' : 'tasks'}.`
    );
  }

  if (parts.length === 0) {
    const fallbackText = cleanProseForSummary(body);
    return fallbackText ? truncateAtWordBoundary(fallbackText, 160) : '';
  }

  return truncateAtWordBoundary(parts.join(' '), 175);
}

function cleanAiTimelineSummaryText(raw: string): string {
  const cleaned = cleanProseForSummary(
    raw
      .replace(/^["'“”„]+|["'“”„]+$/g, '')
      .replace(/^(?:summary|zusammenfassung)\s*:\s*/i, '')
  );
  return truncateAtWordBoundary(cleaned, 185);
}

/**
 * Summarizes referenced timeline notes in a single batched LLM call (with persistent caching,
 * pseudonymization, language support, and deterministic local fallback).
 */
export async function summarizeTimelineNotesWithAiOrFallback(
  notesToSummarize: Note[],
  directory: WorkspaceDirectory,
  config: AiConfig,
  options?: { forceRefresh?: boolean }
): Promise<Record<string, TimelineNoteSummary>> {
  const results: Record<string, TimelineNoteSummary> = {};
  if (notesToSummarize.length === 0) return results;

  const forceRefresh = Boolean(options?.forceRefresh);
  const externalAi = isExternalAiConfigured(config);
  const cache = loadTimelineSummaryCache();
  const pendingNotes: Note[] = [];
  const awaitedPromises: Array<{ noteId: string; promise: Promise<TimelineNoteSummary> }> = [];

  for (const note of notesToSummarize) {
    const sig = computeNoteSummarySignature(note, config);

    if (!note.body.trim()) {
      results[note.id] = {
        summary: '',
        source: 'local',
        provider: 'Local Smart Engine',
        signature: sig,
      };
      continue;
    }

    if (!forceRefresh) {
      if (note.aiSummary?.trim() && note.aiSummarySignature === sig) {
        results[note.id] = {
          summary: note.aiSummary.trim(),
          source: note.aiSummarySource || 'ai',
          provider: note.aiSummaryProvider || 'AI Summary',
          signature: sig,
        };
        continue;
      }

      const cached = cache[note.id];
      if (cached && cached.signature === sig) {
        results[note.id] = {
          summary: cached.summary,
          source: cached.source,
          provider: cached.provider,
          signature: cached.signature,
        };
        continue;
      }
    }

    if (!externalAi) {
      const localSummary = buildLocalTimelineSummary(note, directory);
      const item: TimelineNoteSummary = {
        summary: localSummary,
        source: 'local',
        provider: 'Local Smart Engine',
        signature: sig,
      };
      cache[note.id] = { ...item, signature: sig, updatedAt: Date.now() };
      results[note.id] = item;
      continue;
    }

    const inflightKey = `${note.id}:${sig}${forceRefresh ? ':refresh' : ''}`;
    const existingPromise = inFlightTimelineSummaries.get(inflightKey);
    if (existingPromise) {
      awaitedPromises.push({ noteId: note.id, promise: existingPromise });
    } else {
      pendingNotes.push(note);
    }
  }

  if (!externalAi) {
    persistTimelineSummaryCache();
    return results;
  }

  const language = getEffectiveAiLanguage(config);
  const langMeta = AI_LANGUAGE_OPTIONS.find((opt) => opt.code === language);
  const providerLabel = formatAiEngineLabel(config);

  const BATCH_SIZE = 8;
  for (let start = 0; start < pendingNotes.length; start += BATCH_SIZE) {
    const batch = pendingNotes.slice(start, start + BATCH_SIZE);
    const batchResolvers = new Map<string, (val: TimelineNoteSummary) => void>();

    for (const note of batch) {
      const sig = computeNoteSummarySignature(note, config);
      const inflightKey = `${note.id}:${sig}${forceRefresh ? ':refresh' : ''}`;
      const p = new Promise<TimelineNoteSummary>((resolve) => {
        batchResolvers.set(note.id, resolve);
      });
      inFlightTimelineSummaries.set(inflightKey, p);
      awaitedPromises.push({ noteId: note.id, promise: p });
    }

    const batchPromise = withAiActivity(
      batch.length === 1 ? 'AI: Summarizing note…' : 'AI: Summarizing timeline notes…',
      config,
      async () => {
        const languageInstruction =
          language === 'en'
            ? 'Write all summaries in English.'
            : `Write all summaries in ${langMeta?.englishName || language} (${langMeta?.label || language}), keeping proper names and identifiers intact.`;

        const systemPrompt = `You summarize workspace notes into crisp executive summaries.
${languageInstruction}
Return STRICT JSON mapping each numbered note key ("1", "2", ...) to a concise 1–2 sentence plain-text summary (max 24 words / ~160 characters each).
Focus on the core takeaway, key decision, or next step—prioritizing any ==highlighted== passages. Do NOT repeat the note title verbatim, do NOT use bullet points or Markdown formatting, and do NOT wrap values in extra quotes.`;

        const userPrompt = batch
          .map((n, idx) => {
            const snippetBody = formatNoteBodyForAi(n.body, 1400);
            return `[${idx + 1}] Title: ${n.title || 'Untitled'} (${n.date})\n${snippetBody}`;
          })
          .join('\n\n---\n\n');

        let parsedMap: Record<string, unknown> | null = null;
        try {
          const llmRes = await callConfiguredLlmDetailed(
            systemPrompt,
            userPrompt,
            config,
            {
              directory,
              notes: batch,
              skipAutoRehydrate: true,
            }
          );
          const jsonMatch = llmRes.rawText.match(/\{[\s\S]*\}/);
          if (jsonMatch) {
            const rawParsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
            const rehydrated = llmRes.session.rehydrateValue(rawParsed);
            if (rehydrated && typeof rehydrated === 'object') {
              parsedMap = rehydrated as Record<string, unknown>;
            }
          }
        } catch {
          parsedMap = null;
        }

        let cacheUpdated = false;
        batch.forEach((note, idx) => {
          const key = String(idx + 1);
          const rawVal = parsedMap?.[key];
          const sig = computeNoteSummarySignature(note, config);
          const inflightKey = `${note.id}:${sig}${forceRefresh ? ':refresh' : ''}`;

          let finalSummary: TimelineNoteSummary;
          if (typeof rawVal === 'string' && rawVal.trim()) {
            const cleaned = cleanAiTimelineSummaryText(rawVal);
            finalSummary = {
              summary: cleaned || buildLocalTimelineSummary(note, directory),
              source: cleaned ? 'ai' : 'local',
              provider: cleaned ? providerLabel : 'Local Smart Engine (Fallback)',
              signature: sig,
            };
            if (cleaned) {
              cache[note.id] = {
                ...finalSummary,
                signature: sig,
                updatedAt: Date.now(),
              };
              cacheUpdated = true;
            }
          } else {
            finalSummary = {
              summary: buildLocalTimelineSummary(note, directory),
              source: 'local',
              provider: 'Local Smart Engine (Fallback)',
              signature: sig,
            };
          }

          inFlightTimelineSummaries.delete(inflightKey);
          batchResolvers.get(note.id)?.(finalSummary);
        });

        if (cacheUpdated) {
          persistTimelineSummaryCache();
        }
      }
    );

    await batchPromise;
  }

  for (const item of awaitedPromises) {
    results[item.noteId] = await item.promise;
  }

  return results;
}

/**
 * Generates (or returns cached) summary for a single note using the configured AI provider
 * or the deterministic local smart engine fallback.
 */
export async function summarizeNoteWithAiOrFallback(
  note: Note,
  directory: WorkspaceDirectory,
  config: AiConfig,
  options?: { forceRefresh?: boolean }
): Promise<TimelineNoteSummary> {
  if (options?.forceRefresh) {
    clearCachedTimelineSummaries([note.id]);
  }
  const map = await summarizeTimelineNotesWithAiOrFallback([note], directory, config, options);
  return (
    map[note.id] || {
      summary: buildLocalTimelineSummary(note, directory),
      source: 'local',
      provider: 'Local Smart Engine',
      signature: computeNoteSummarySignature(note, config),
    }
  );
}
