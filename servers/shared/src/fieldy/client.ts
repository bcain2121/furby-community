export const FIELDY_API_BASE_URL = 'https://api.fieldy.ai/api/public/v2';

export interface FieldyConversation {
  id: string;
  title?: string | null;
  summary?: string | null;
  content?: string | null;
  startTime: string;
  endTime?: string | null;
  updatedAt: string;
  speakers?: string[];
  keywords?: string[];
  type?: 'FULL' | 'BRIEF';
}

export interface FieldyTranscription {
  id?: string;
  text: string;
  timestamp?: string;
  speaker?: string | null;
  speakerProfileId?: string | null;
  start?: number;
  end?: number;
  createdAt?: string;
  source?: string;
  conversationId?: string;
}

interface FieldyPage<T> {
  items: T[];
  nextCursor?: string | null;
}

export interface FieldyApiClientOptions {
  apiKey: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxPages?: number;
}

export class FieldyApiClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxPages: number;

  constructor(options: FieldyApiClientOptions) {
    if (!options.apiKey.trim()) throw new Error('A Fieldy API key is required.');
    this.apiKey = options.apiKey.trim();
    this.baseUrl = (options.baseUrl ?? FIELDY_API_BASE_URL).replace(/\/$/u, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = Math.max(1_000, options.timeoutMs ?? 15_000);
    this.maxPages = Math.max(1, options.maxPages ?? 20);
  }

  async listConversations(input: { startTime: string; endTime: string }) {
    return this.getAllPages<FieldyConversation>('/conversations', {
      startTime: input.startTime,
      endTime: input.endTime,
      mode: 'intersects-range',
      pageSize: '50',
    });
  }

  async refreshConversation(conversation: FieldyConversation) {
    const matches = await this.listConversations({
      startTime: conversation.startTime,
      endTime: conversation.endTime ?? new Date().toISOString(),
    });
    return matches.find((item) => item.id === conversation.id) ?? conversation;
  }

  async listTranscriptions(conversation: FieldyConversation) {
    return this.getAllPages<FieldyTranscription>('/transcriptions', {
      startTime: conversation.startTime,
      ...(conversation.endTime ? { endTime: conversation.endTime } : {}),
      conversationId: conversation.id,
      pageSize: '1000',
      order: 'asc',
    });
  }

  private async getAllPages<T>(path: string, query: Record<string, string>) {
    const items: T[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < this.maxPages; page += 1) {
      const result = await this.getPage<T>(path, { ...query, ...(cursor ? { cursor } : {}) });
      items.push(...result.items);
      cursor = result.nextCursor || undefined;
      if (!cursor) return items;
    }
    throw new Error(`Fieldy pagination exceeded the ${this.maxPages}-page safety limit.`);
  }

  private async getPage<T>(path: string, query: Record<string, string>): Promise<FieldyPage<T>> {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          Accept: 'application/json',
          'User-Agent': 'furby-assistant-fieldy/1.0',
        },
        signal: controller.signal,
      });
      if (!response.ok) {
        const retryAfter = response.headers.get('retry-after');
        throw new Error(
          `Fieldy API returned HTTP ${response.status}${retryAfter ? ` (retry after ${retryAfter}s)` : ''}.`,
        );
      }
      const value = (await response.json()) as Partial<FieldyPage<T>>;
      if (!Array.isArray(value.items))
        throw new Error('Fieldy API returned an invalid paginated response.');
      return {
        items: value.items,
        nextCursor: typeof value.nextCursor === 'string' ? value.nextCursor : null,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
