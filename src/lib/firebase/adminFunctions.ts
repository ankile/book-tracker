// Admin-only callables. Their response decoders live in utils/adminCatalog.ts,
// so they sit apart from functions.ts: only the admin console imports this
// module, and reader routes never ship the admin decoders.
import { httpsCallable } from 'firebase/functions';
import { fns } from './functions.ts';
import type {
  AdminCatalogApplyRequest,
  AdminCatalogApplyResponse,
  AdminReviewRequest,
  AdminReviewResponse,
} from '../interfaces/catalog.ts';
import {
  decodeAdminCatalogApplyResponse,
  decodeAdminReviewResponse,
} from '../utils/adminCatalog.ts';

const adminCatalogApplyCallable = httpsCallable<AdminCatalogApplyRequest, unknown>(fns, 'admin-catalogapply');
const adminReviewCallable = httpsCallable<AdminReviewRequest, unknown>(fns, 'admin-review');

export async function adminCatalogApply(
  request: AdminCatalogApplyRequest,
): Promise<AdminCatalogApplyResponse> {
  return decodeAdminCatalogApplyResponse((await adminCatalogApplyCallable(request)).data);
}

export async function adminReview(request: AdminReviewRequest): Promise<AdminReviewResponse> {
  return decodeAdminReviewResponse((await adminReviewCallable(request)).data);
}
