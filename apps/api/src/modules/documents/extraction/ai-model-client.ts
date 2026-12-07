import type { CallableModel } from '../../admin/admin.service';
import {
  resolveAllowedProbeTargets,
  type EndpointPolicyOptions,
} from '../../admin/outbound-url-policy';

export interface AiInferenceImage {
  readonly data: Buffer;
  readonly mimeType: string;
}

export interface AiInferenceRequest {
  readonly model: CallableModel;
  readonly prompt: string;
  readonly images?: readonly AiInferenceImage[];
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

  const content = [
    ...(request.images ?? []).map((img) => ({
      type: 'image' as const,
      source: {
        type: 'base64' as const,
        media_type: img.mimeType,
        data: img.data.toString('base64'),
      },
    })),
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
    throw new Error(`HTTP ${response.status}`);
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
  const messageContent =
    images.length > 0
      ? [
          { type: 'text' as const, text: request.prompt },
          ...images.map((img) => ({
            type: 'image_url' as const,
            image_url: {
              url: `data:${img.mimeType};base64,${img.data.toString('base64')}`,
            },
          })),
        ]
      : request.prompt;

  const basePayload = {
    model: request.model.modelIdentifier,
    temperature: 0,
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

  if (response.status === 400) {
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
    throw new Error(`HTTP ${response.status}`);
  }

  const json = (await response.json()) as {
    choices?: Array<{ message?: { content?: unknown } }>;
  };
  const content = json?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  return joinTextBlocks(content);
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
