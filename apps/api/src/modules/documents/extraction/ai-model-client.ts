import type { CallableModel } from '../../admin/admin.service';
import {
  resolveAllowedProbeTargets,
  type EndpointPolicyOptions,
} from '../../admin/outbound-url-policy';

export interface AiInferenceImage {
  readonly data: Buffer;
  readonly mimeType: string;
}

export interface AiInferenceDocument {
  readonly data: Buffer;
  readonly mimeType: 'application/pdf';
  readonly fileName: string;
}

export interface AiInferenceRequest {
  readonly model: CallableModel;
  readonly prompt: string;
  readonly images?: readonly AiInferenceImage[];
  /** Optional OpenAI-compatible vision detail hint ('high' preserves small document digits). */
  readonly imageDetail?: 'auto' | 'low' | 'high';
  /** Native PDF payload used for cloud models when no page image could be extracted. */
  readonly document?: AiInferenceDocument;
  readonly timeoutMs: number;
  readonly jsonSchema?: unknown;
}

export interface AiModelClientDeps {
  readonly fetchImpl?: typeof fetch;
  readonly policyOptions?: EndpointPolicyOptions;
}

const ANTHROPIC_VERSION = '2023-06-01';
const ANTHROPIC_MAX_TOKENS = 2048;

function clampTimeoutMs(rawTimeoutMs: number): number {
  if (!Number.isFinite(rawTimeoutMs)) return 30_000;
  return Math.max(1_000, Math.min(180_000, Math.round(rawTimeoutMs)));
}

function assertNoRedirect(response: Response): void {
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers?.get?.('location') ?? 'an unstated location';
    throw new Error(
      `Model endpoint responded with a redirect (HTTP ${response.status} to ${location}); redirects are refused.`,
    );
  }
}

async function readSafeHttpErrorDetail(response: Response): Promise<string> {
  try {
    const raw = await response.text();
    if (!raw.trim()) return `HTTP ${response.status}`;
    let detail = raw;
    try {
      const parsed = JSON.parse(raw) as {
        error?: string | { message?: unknown };
        message?: unknown;
      };
      if (typeof parsed?.error === 'string') {
        detail = parsed.error;
      } else if (typeof parsed?.error?.message === 'string') {
        detail = parsed.error.message;
      } else if (typeof parsed?.message === 'string') {
        detail = parsed.message;
      }
    } catch {
      // Plain-text error body.
    }
    const sanitized = detail
      .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [redacted]')
      .replace(/sk-[A-Za-z0-9_-]{8,}/gi, '[redacted]')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 160);
    return sanitized ? `HTTP ${response.status}: ${sanitized}` : `HTTP ${response.status}`;
  } catch {
    return `HTTP ${response.status}`;
  }
}

function joinTextBlocks(blocks: unknown): string | null {
  if (!Array.isArray(blocks)) return null;
  const text = blocks
    .filter(
      (block): block is { type?: string; text: string } =>
        typeof block === 'object' &&
        block !== null &&
        (block as { type?: unknown }).type === 'text' &&
        typeof (block as { text?: unknown }).text === 'string',
    )
    .map((block) => block.text)
    .join('');
  return text.length > 0 ? text : null;
}

async function invokeAnthropic(
  messagesUrl: string,
  request: AiInferenceRequest,
  timeoutMs: number,
  fetcher: typeof fetch,
): Promise<string | null> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'anthropic-version': ANTHROPIC_VERSION,
    ...(request.model.decryptedApiKey
      ? { 'x-api-key': request.model.decryptedApiKey }
      : {}),
  };

  const imageBlocks = (request.images ?? []).map((img) => ({
    type: 'image' as const,
    source: {
      type: 'base64' as const,
      media_type: img.mimeType,
      data: img.data.toString('base64'),
    },
  }));

  const documentBlocks =
    imageBlocks.length === 0 && request.document
      ? [
          {
            type: 'document' as const,
            source: {
              type: 'base64' as const,
              media_type: request.document.mimeType,
              data: request.document.data.toString('base64'),
            },
          },
        ]
      : [];

  const content = [
    ...imageBlocks,
    ...documentBlocks,
    { type: 'text' as const, text: request.prompt },
  ];

  const response = await fetcher(messagesUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: request.model.modelIdentifier,
      max_tokens: ANTHROPIC_MAX_TOKENS,
      temperature: 0,
      messages: [{ role: 'user', content }],
    }),
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'manual',
  });

  assertNoRedirect(response);
  if (!response.ok) {
    throw new Error(await readSafeHttpErrorDetail(response));
  }

  const json = (await response.json()) as {
    content?: Array<{ type?: string; text?: string }>;
  };
  return joinTextBlocks(json?.content);
}

async function invokeOpenAiCompatible(
  chatUrl: string,
  request: AiInferenceRequest,
  timeoutMs: number,
  fetcher: typeof fetch,
): Promise<string | null> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(request.model.decryptedApiKey
      ? { Authorization: `Bearer ${request.model.decryptedApiKey}` }
      : {}),
  };

  const images = request.images ?? [];
  let messageContent: unknown;
  if (images.length > 0) {
    messageContent = [
      { type: 'text' as const, text: request.prompt },
      ...images.map((img) => ({
        type: 'image_url' as const,
        image_url: {
          url: `data:${img.mimeType};base64,${img.data.toString('base64')}`,
          ...(request.imageDetail ? { detail: request.imageDetail } : {}),
        },
      })),
    ];
  } else if (request.document) {
    if (request.model.providerType === 'LOCAL') {
      throw new Error(
        'Local OpenAI-compatible endpoints require page images and do not accept raw PDF payloads.',
      );
    }
    messageContent = [
      { type: 'text' as const, text: request.prompt },
      {
        type: 'file' as const,
        file: {
          filename: request.document.fileName,
          file_data: `data:${request.document.mimeType};base64,${request.document.data.toString('base64')}`,
        },
      },
    ];
  } else {
    messageContent = request.prompt;
  }

  const basePayload = {
    model: request.model.modelIdentifier,
    temperature: 0,
    max_tokens: 2048,
    messages: [{ role: 'user' as const, content: messageContent }],
  };

  const responseFormat =
    request.jsonSchema !== undefined &&
    request.jsonSchema !== null &&
    request.model.providerType === 'LOCAL'
      ? request.jsonSchema
      : { type: 'json_object' as const };

  let response = await fetcher(chatUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({ ...basePayload, response_format: responseFormat }),
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'manual',
  });

  if (response.status === 400 || response.status === 422) {
    response = await fetcher(chatUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(basePayload),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'manual',
    });
  }

  assertNoRedirect(response);
  if (!response.ok) {
    throw new Error(await readSafeHttpErrorDetail(response));
  }

  const json = (await response.json()) as {
    choices?: Array<{ message?: { content?: unknown; reasoning_content?: unknown } }>;
  };
  const message = json?.choices?.[0]?.message;
  const content = message?.content;
  if (typeof content === 'string' && content.trim().length > 0) return content;
  const joined = joinTextBlocks(content);
  if (joined && joined.trim().length > 0) return joined;
  if (typeof message?.reasoning_content === 'string' && message.reasoning_content.trim().length > 0) {
    return message.reasoning_content;
  }
  return typeof content === 'string' ? content : null;
}

/**
 * Invokes an SSRF-validated external or local HTTP AI model endpoint using
 * either Anthropic Messages or OpenAI-compatible Chat Completions.
 */
export async function invokeAiModel(
  request: AiInferenceRequest,
  deps?: AiModelClientDeps,
): Promise<string | null> {
  if (!request.model.endpointUrl?.trim()) {
    return null;
  }

  const target = await resolveAllowedProbeTargets(
    request.model.endpointUrl,
    deps?.policyOptions,
  );
  if (!target.allowed) {
    throw new Error(
      `Model endpoint blocked by outbound URL policy: ${target.reason}`,
    );
  }

  const fetcher = deps?.fetchImpl ?? fetch;
  const timeoutMs = clampTimeoutMs(request.timeoutMs);

  if (target.isAnthropic) {
    if (!target.messagesUrl) {
      throw new Error('Anthropic endpoint did not resolve to a messages URL.');
    }
    return invokeAnthropic(target.messagesUrl, request, timeoutMs, fetcher);
  }

  if (!target.chatUrl) {
    throw new Error('Model endpoint did not resolve to a chat completions URL.');
  }
  return invokeOpenAiCompatible(target.chatUrl, request, timeoutMs, fetcher);
}
