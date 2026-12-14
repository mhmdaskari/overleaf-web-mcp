# Comparison

How this project compares with Overleaf's own MCP server and with other Overleaf MCP servers: the
three most-starred and the two closest in design, each checked against its own source code on
2026-12-06. Overleaf's server is hosted and its source is not public, so its column was checked
against [its documentation](https://docs.overleaf.com/integrations-and-add-ons/overleaf-mcp) on
2026-12-14, and a feature its tool list does not offer is marked ❌. They change often, so follow
the links for their current state. The capability rows describe each project's MCP tools.
✅ supported, 🟡 partly (see the notes), ❌ not supported, – not documented.

| | **This project** | [Overleaf MCP](https://docs.overleaf.com/integrations-and-add-ons/overleaf-mcp) (official) | [OverleafMCP](https://github.com/mjyoo2/OverleafMCP) | [olcli](https://github.com/aloth/olcli) | [overleaf-mcp-server](https://github.com/YounesBensafia/overleaf-mcp-server) | [overleaf-mcp-rt](https://github.com/DanielHou315/overleaf-mcp-rt) | [netique/overleaf-mcp](https://github.com/netique/overleaf-mcp) |
| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| Connects through | Web session | Overleaf's hosted server | Git bridge | Web session | Git bridge | Web session | Web session |
| Tools | 41 | 10 | 8 | 22 | 5 | 29 | 33 |
| Works without an MCP client (command line or library) | ✅ | ❌ | ❌ | ✅ | ❌ | ❌ | ❌ |
| Works without the Git bridge | ✅ | ✅ | ❌ | ✅ | ❌ | ✅ | ✅ |
| Self-hosted Overleaf | ✅ | ❌ᵃ | ❌ | ✅ | ❌ | ✅ | 🟡¹ |
| List and search your projects | ✅ | 🟡ᵇ | 🟡² | 🟡³ | ❌ | 🟡⁴ | ✅ |
| Returns a document's text to the assistant | ✅ | ✅ | ✅ | 🟡⁵ | ✅ | ✅ | ✅ |
| Sends edits as collaborative OT operations, not whole files | ✅ | – | ❌ | 🟡⁶ | ❌ | ✅ | ✅ |
| Refuses an edit if the document changed since it was read | ✅ | 🟡ᶜ | 🟡⁷ | ❌ | 🟡⁷ | ✅ | 🟡⁸ |
| Writes as tracked changes when asked | ✅ | 🟡ᵈ | ❌ | 🟡⁹ | ❌ | 🟡¹⁰ | ✅ |
| Accepts or rejects tracked changes | ✅ | ❌ | ❌ | 🟡¹¹ | ❌ | ❌ | ✅ |
| Reads and replaces one `\section` | ✅ | ❌ | ✅ | ❌ | ❌ | ❌ | ❌ |
| Creates, renames, moves, and deletes files and folders | ✅ | 🟡ᵉ | 🟡¹² | ✅ | 🟡¹² | ✅ | ✅ |
| Uploads and downloads binary files | ✅ | ❌ | ❌ | ✅ | ❌ | ✅ | ✅ |
| Compares a local folder with the project | ✅ | ❌ | ❌ | ✅ | ❌ | ❌ | ❌ |
| Compiles on Overleaf | ✅ | ✅ | ❌ | ✅ | ❌ | ✅ | ✅ |
| Reads the compile log and errors | ✅ | ✅ | ❌ | ❌ | ❌ | ✅ | ✅ |
| Review comments: list, reply, add, resolve | ✅ | ❌ | ❌ | ✅ | ❌ | ✅ | ✅ |
| Creates, clones, imports, archives, and deletes projects | ✅ | 🟡ᶠ | ❌ | 🟡¹³ | ❌ | 🟡¹⁴ | 🟡¹⁵ |
| Organizes projects with tags | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| Saves the root document, compiler, and TeX Live image | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ |
| Reads project history | ✅ | ❌ | ❌ | ❌ | ❌ | 🟡¹⁶ | ✅ |
| Installs from | npm | Nothing to install | npm | npm, Homebrew | PyPI | npm | npm |
| License | MIT | Overleaf service | MIT | MIT | MIT | AGPL-3.0 | AGPL-3.0 |

## Notes

1. Documented, but sign-in appears to require overleaf.com's `overleaf_session2` cookie, which Community Edition does not set by default.
2. Only the projects named in its own configuration.
3. Lists projects without search, and leaves out archived and trashed ones.
4. Lists projects, with no search or filter.
5. Files are saved to the server's disk; no tool returns a document's text.
6. Ordinary edits upload whole files; only its tracked-change tools send OT operations.
7. Git rejects the push if Overleaf moved on after the tool's own pull, but an edit made between the assistant's read and that pull is overwritten.
8. Only with `strict_version: true`; by default a concurrent edit is reported after the write.
9. An experimental tool turns edits already made as plain text into tracked changes, in ShareJS documents only; a new edit cannot be written as tracked.
10. In documents that use Overleaf's older ShareJS text OT only, not history-ot, and only where Overleaf offers the review panel.
11. Accepts any tracked change, but rejects only in documents that use Overleaf's older ShareJS text OT, not history-ot.
12. Creates files by writing them; no rename, move, or delete.
13. Creates and renames projects.
14. Creates, clones, renames, archives, and trashes projects; no import or permanent delete.
15. Creates projects only.
16. Reports what collaborators changed during the session.

### Overleaf MCP

Overleaf's server is available only to individual premium plans, not group subscriptions or
Overleaf Commons, and only from Claude, Claude Code, ChatGPT, Codex, and Antigravity: other MCP
clients are refused at sign-in. It signs in with OAuth at `https://mcp.overleaf.com/mcp`, and
access lapses after 30 days without use. It is rolling out to eligible accounts in phases. Because
it is Overleaf's own, it carries none of the terms-of-service risk of driving the web editor's
private endpoints.

- ᵃ Its documentation does not mention self-hosted Overleaf or Server Pro.
- ᵇ Lists up to 10 projects the account owns, with no search.
- ᶜ `overleaf_replace_file` refuses a stale version token from `overleaf_fetch_file`;
  `overleaf_edit_file` applies exact-text replacements with no version check.
- ᵈ Edits are tracked only while the account's own review mode is on in that project; a call cannot
  ask for it.
- ᵉ Creates text files and missing folders; no rename, move, or delete.
- ᶠ Creates projects only.

[Internals](internals.md#related-projects) lists further related projects and how each connects to
Overleaf.
