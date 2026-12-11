/** RFC 9457 problem details with stable type URIs. */
export class Problem extends Error {
  constructor(
    public readonly status: number,
    public readonly type: string,
    public readonly title: string,
    public readonly detail?: string,
    public readonly extra: Record<string, unknown> = {}
  ) {
    super(detail ?? title);
  }
}

const base = 'https://docs.platform.example/problems/';

export const badRequest = (detail: string, extra: Record<string, unknown> = {}) =>
  new Problem(400, `${base}bad-request`, 'Bad request', detail, extra);
export const validation = (detail: string, errors: unknown) =>
  new Problem(422, `${base}validation`, 'Validation failed', detail, { errors });
export const unauthorized = (detail = 'Authentication required') =>
  new Problem(401, `${base}unauthorized`, 'Unauthorized', detail);
export const forbidden = (detail = 'You do not have permission to do this') =>
  new Problem(403, `${base}forbidden`, 'Forbidden', detail);
export const notFound = (what: string) => new Problem(404, `${base}not-found`, 'Not found', `${what} was not found`);
export const conflict = (detail: string, extra: Record<string, unknown> = {}) =>
  new Problem(409, `${base}conflict`, 'Conflict', detail, extra);
export const guardFailed = (detail: string, missing: string[]) =>
  new Problem(409, `${base}transition-guard`, 'Transition refused', detail, { missing });
export const unavailable = (detail: string) => new Problem(503, `${base}unavailable`, 'Service unavailable', detail);
export const tooMany = (detail: string) => new Problem(429, `${base}rate-limited`, 'Too many requests', detail);
