# anemia-cli

Command-line interface for [Anemia Nexus](https://github.com/anemiamiyo/anemia-nexus).

```bash
npm install -g anemia-cli

nex init --yes
nex build
nex status
nex references useThing
nex api-diff --fail-on breaking
```

The package installs three identical entry points: `nex`, `anex` and
`anemia`. It also exposes a small library entry for tooling:

```js
import { run, PACKAGE_VERSION } from 'anemia-cli';
```

- Requires Node.js >= 22.16.0.
- ESM only.
- The CLI never executes project scripts; configuration is data-first.

See the repository README for the full command reference and exit codes.
