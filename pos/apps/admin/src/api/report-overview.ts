import {
  OverviewReportSchema,
  ReportTargetsSettingSchema,
  type OverviewReport,
  type ReportTargetsSetting,
  type ReportTargetsSettingsInput,
} from '@cassidys/contracts';
import { request } from './menu-admin';

/** RPT-O: the Overview's figures and "Needs a look" list for business dates (REPORTS_VIEW). */
export async function getOverviewReport(from: string, to: string): Promise<OverviewReport> {
  const query = new URLSearchParams({ from, to }).toString();
  return OverviewReportSchema.parse(await request<unknown>('GET', `/v1/reports/overview?${query}`));
}

/** The query the report targets section reads (its own route, apart from the other sections). */
export const REPORT_TARGETS_QUERY_KEY = ['report-targets'] as const;

/** The labor target, the late-delivery minutes and the daypart starts (REPORTS_VIEW). */
export async function getReportTargets(): Promise<ReportTargetsSetting> {
  return ReportTargetsSettingSchema.parse(
    await request<unknown>('GET', '/v1/store-settings/report-targets'),
  );
}

/** `key` is made once per Save press, so a resend of that press is one change on the hub. */
export async function saveReportTargets(
  settings: ReportTargetsSettingsInput,
  key: string,
): Promise<ReportTargetsSetting> {
  return ReportTargetsSettingSchema.parse(
    await request<unknown>('PUT', '/v1/store-settings/report-targets', {
      body: JSON.stringify(settings),
      headers: { 'idempotency-key': key },
    }),
  );
}
