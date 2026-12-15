import { runDelegation } from "./delegation-fixture.mjs";

await runDelegation({ count: 4, concurrency: 2 });
