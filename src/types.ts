export type NoteScope = 'inbox' | 'internal' | 'client';

export type TaskStatus = 'todo' | 'done';
export type TaskPriority = 'high' | 'medium' | 'low';
export type DecisionStatus = 'agreed' | 'proposed' | 'superseded';

export interface Client {
  id: string;
  name: string;
  color: string;
  domain?: string;
  industry?: string;
}

export interface Project {
  id: string;
  name: string;
  scope: 'client' | 'internal';
  clientId: string | null;
  status: 'active' | 'on-hold' | 'completed';
}

export interface Person {
  id: string;
  name: string;
  role?: string;
  email?: string;
  clientId: string | null;
  isInternal?: boolean;
}

export interface NoteOriginalSnapshot {
  title: string;
  body: string;
  capturedAt: string; // ISO timestamp
  provider?: string;
}

export interface Note {
  id: string;
  title: string;
  date: string; // YYYY-MM-DD
  scope: NoteScope;
  clientId: string | null;
  projectId: string | null;
  participants: string[]; // Person names who attended
  labels: string[]; // Explicit header labels (combined with inline #labels in views)
  body: string; // Source-of-truth Markdown
  aiSummary?: string; // Persisted AI/local summary of this note
  aiSummarySignature?: string; // Signature of content + AI config when summary was generated
  aiSummaryProvider?: string; // Engine label that generated the summary
  aiSummarySource?: 'ai' | 'local'; // External LLM vs deterministic local summary
  originalBeforeAi?: NoteOriginalSnapshot; // Preserved original note before AI restructuring (hidden by default)
  createdAt: string;
  updatedAt: string;
  filePath?: string;
}

export interface ParsedTask {
  id: string;
  noteId: string;
  noteTitle: string;
  noteDate: string;
  clientId: string | null;
  projectId: string | null;
  lineIndex: number;
  rawLine: string;
  status: TaskStatus;
  text: string;
  owner: string | null;
  dueDate: string | null;
  priority: TaskPriority | null;
  labels: string[];
}

export interface ParsedDecision {
  id: string;
  noteId: string;
  noteTitle: string;
  noteDate: string;
  clientId: string | null;
  projectId: string | null;
  lineIndex: number;
  rationaleLineIndex: number | null;
  rawLine: string;
  status: DecisionStatus;
  text: string;
  rationale: string | null;
  stakeholders: string[];
  labels: string[];
}

export type RetroSignalRating = 'high' | 'normal' | 'low';

export type TaskHorizonBucket = 'today' | 'tomorrow' | 'this-week' | 'sometime' | 'date';

export interface NoteRetroFeedback {
  noteId: string;
  rating: RetroSignalRating;
  comment?: string;
  reviewedDate: string; // YYYY-MM-DD
  updatedAt: string; // ISO timestamp
}

export interface TaskRetroPlan {
  key: string;
  taskId?: string;
  noteId: string;
  taskText: string;
  bucket: TaskHorizonBucket;
  /** Target ISO date (YYYY-MM-DD) when bucket is 'tomorrow', 'date', or 'today' */
  targetDate?: string | null;
  /** End-of-horizon ISO date (YYYY-MM-DD) when bucket is 'this-week' */
  untilDate?: string | null;
  starred?: boolean;
  comment?: string;
  reviewedDate: string; // YYYY-MM-DD
  updatedAt: string; // ISO timestamp
}

export interface DecisionRetroFeedback {
  key: string;
  decisionId?: string;
  noteId: string;
  decisionText: string;
  rating: RetroSignalRating;
  comment?: string;
  reviewedDate: string; // YYYY-MM-DD
  updatedAt: string; // ISO timestamp
}

export interface DailyRetroDayEntry {
  date: string; // YYYY-MM-DD
  steeringNote?: string;
  completedAt?: string | null;
  updatedAt: string; // ISO timestamp
}

export interface DailyRetroStore {
  notes: Record<string, NoteRetroFeedback>;
  tasks: Record<string, TaskRetroPlan>;
  decisions: Record<string, DecisionRetroFeedback>;
  days: Record<string, DailyRetroDayEntry>;
}

export interface WorkspaceDirectory {
  clients: Client[];
  projects: Project[];
  people: Person[];
  customLabels: string[];
  sensitiveTerms?: string[];
  dailyRetro?: DailyRetroStore;
}

export type AiProviderType = 'local' | 'openai' | 'azure' | 'gemini' | 'anthropic';

export type AiOutputLanguage = 'en' | 'de' | 'fr' | 'es' | 'it';

export interface AiConfig {
  provider: AiProviderType;
  apiKey: string;
  model: string;
  baseUrl?: string; // OpenAI-compatible gateway or Azure endpoint
  azureDeployment?: string;
  azureApiVersion?: string;
  /** Defaults to true (enabled) when undefined so all external LLM calls are pseudonymized by default */
  pseudonymize?: boolean;
  /** Output language for Daily Briefing & AI-generated summaries (defaults to 'en') */
  language?: AiOutputLanguage;
}

export type AiPrivacyCategory =
  | 'PERSON'
  | 'ORG'
  | 'PROJECT'
  | 'TERM'
  | 'NOTE'
  | 'EMAIL'
  | 'PHONE'
  | 'IBAN'
  | 'URL';

export interface AiPrivacyReport {
  enabled: boolean;
  maskedCount: number;
  totalReplacements: number;
  countsByCategory: Partial<Record<AiPrivacyCategory, number>>;
  scrubbedSystemPrompt: string;
  scrubbedUserPrompt: string;
}

export interface AiStructureProposal {
  suggestedTitle: string;
  suggestedScope: NoteScope;
  suggestedClientId: string | null;
  suggestedProjectId: string | null;
  suggestedParticipants: string[];
  suggestedLabels: string[];
  extractedTasks: Array<{
    text: string;
    owner: string | null;
    dueDate: string | null;
    priority: TaskPriority | null;
    labels: string[];
  }>;
  extractedDecisions: Array<{
    text: string;
    status: DecisionStatus;
    stakeholders: string[];
    rationale: string | null;
    labels: string[];
  }>;
  restructuredBody: string;
  usedProvider: string;
  privacyReport?: AiPrivacyReport;
}

export interface TimelineMatchParams {
  people: boolean;
  topics: boolean;
  title: boolean;
}

export interface RelatedNoteMatch {
  note: Note;
  score: number;
  reasons: string[];
  snippet: string;
  matchedBy: {
    directLink: 'mutual' | 'outgoing' | 'incoming' | null;
    people: string[];
    labels: string[];
    titleTerms: string[];
  };
}

export type ActiveMainView = 'notes' | 'tasks' | 'decisions' | 'reports' | 'people';

export type InitialLayoutMode = 'focus' | 'standard';

export interface WorkspacePreferences {
  startupLayout: InitialLayoutMode;
  focusOnNewNote: boolean;
}

export interface NoteFilter {
  kind: 'all' | 'inbox' | 'internal' | 'client' | 'project' | 'label' | 'person';
  clientId?: string;
  projectId?: string;
  label?: string;
  personName?: string;
}

export interface SyncTombstones {
  notes: Record<string, string>; // noteId -> ISO deletedAt
  clients: Record<string, string>; // clientId -> ISO deletedAt
  projects: Record<string, string>; // projectId -> ISO deletedAt
  people: Record<string, string>; // lowerCasePersonName -> ISO deletedAt
}

export type SyncProviderMode = 'none' | 'folder' | 'gdrive';

export interface GoogleDriveConfig {
  enabled: boolean;
  clientId: string;
  accessToken: string;
  tokenExpiresAt: number; // epoch ms
  folderId: string;
  folderName: string;
  userEmail?: string;
  autoSync: boolean;
}

