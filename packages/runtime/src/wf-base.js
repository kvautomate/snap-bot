// Workflow base classes. As of the 2026 runtime, WorkflowEntrypoint is
// exported from `cloudflare:workers` (alongside WorkerEntrypoint/DurableObject)
// — `cloudflare:workflows` only provides NonRetryableError. Verified live via
// a probe worker (2026-12-19).

import { WorkflowEntrypoint } from 'cloudflare:workers';

export { WorkflowEntrypoint };
