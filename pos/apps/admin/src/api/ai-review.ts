import {
  AiOrderReviewDetailSchema,
  AiOrderReviewListSchema,
  AiTranscriptSettingsSchema,
  type AiOrderReviewDetail,
  type AiOrderReviewList,
  type AiTranscriptSettings,
} from '@cassidys/contracts';
import { request } from './menu-admin';

/** M7-T11: AI phone orders by business date, with what staff changed (REPORTS_VIEW). */
export async function getAiReview(from: string, to: string): Promise<AiOrderReviewList> {
  const query = new URLSearchParams({ from, to }).toString();
  return AiOrderReviewListSchema.parse(
    await request<unknown>('GET', `/v1/ai-orders/review?${query}`),
  );
}

/** One AI order with its redacted call transcript. The hub logs each read. */
export async function getAiReviewDetail(orderId: string): Promise<AiOrderReviewDetail> {
  return AiOrderReviewDetailSchema.parse(
    await request<unknown>('GET', `/v1/ai-orders/${encodeURIComponent(orderId)}/review`),
  );
}

export async function getTranscriptSettings(): Promise<AiTranscriptSettings> {
  return AiTranscriptSettingsSchema.parse(
    await request<unknown>('GET', '/v1/ai-transcripts/settings'),
  );
}

/** Switch transcripts on or off and set how long they are kept (CUSTOMER_PRIVACY). */
export async function saveTranscriptSettings(
  settings: AiTranscriptSettings,
): Promise<AiTranscriptSettings> {
  return AiTranscriptSettingsSchema.parse(
    await request<unknown>('PUT', '/v1/ai-transcripts/settings', {
      body: JSON.stringify(settings),
    }),
  );
}
