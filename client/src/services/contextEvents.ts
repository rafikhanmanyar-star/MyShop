/** Events between the API client and the screens about the business context (branch, terminal) the app holds on this computer. */

/** The saved branch is not a branch of this shop any more (the shop's data was replaced). detail: { stale: string }. The client has already dropped it. */
export const BRANCH_INVALID_EVENT = 'myshop:branch-invalid';

/**
 * The service REJECTED requests for a reason the screens cannot show as data: the saved branch cannot be repaired automatically, or the session
 * belongs to another shop. A rejected request is never presented as an empty list. detail: { kind, status, code, path }.
 */
export const API_PROBLEM_EVENT = 'myshop:api-problem';

export type ApiProblemKind = 'invalid-branch' | 'wrong-shop';

export interface ApiProblem { kind: ApiProblemKind; status: number; code: string; path: string }
