# anemia-core

Deterministic indexing, storage, query, audit and API-Surface engine behind
[Anemia Nexus](https://github.com/anemiamiyo/anemia-nexus).

```bash
npm install anemia-core
```

```js
import { buildWorkspace, loadConfig, querySymbol } from 'anemia-core';

const loaded = await loadConfig({ projectRoot: process.cwd() });
await buildWorkspace({ projectRoot: process.cwd(), loadedConfig: loaded });
const result = await querySymbol(
  { projectRoot: process.cwd(), cwd: process.cwd() },
  'mySymbol',
  true,
);
console.log(result.envelope.items);
```

- Requires Node.js >= 22.16.0 (uses the built-in `node:sqlite`).
- ESM only; no CommonJS build is published.
- Writes only inside `.nexus/` in the analysed project.

See the repository README for the complete command and contract reference.
