# anemia-mcp

Model Context Protocol (stdio) server for
[Anemia Nexus](https://github.com/anemiamiyo/anemia-nexus).

```bash
npx anemia-cli print mcp-config --client dsh
```

The server exposes the indexed workspace through eight tools (`status`,
`search`, `symbol`, `references`, `deps`, `impact`, `context`, `refresh`).
`refresh` is the only writer. Machine output is available on both the `json`
and `lines` tracks; untrusted repository text is sanitised before it reaches
`content`.

- Requires Node.js >= 22.16.0.
- ESM only.
- Reads the same `.nexus/` index as the CLI and never writes outside it.

See `docs/14-agent-integration.md` in the repository for the full contract.
