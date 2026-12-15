import { runDelegation } from "./delegation-fixture.mjs";

// 请求 128 路并行，实际受本次 DSH 默认 8 个活动名额限制。
await runDelegation({ count: 128, concurrency: 128 });
