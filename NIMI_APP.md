# Youth Fantasy Engine

Youth Fantasy Engine is a long-form fiction writing workbench that connects worldbuilding, characters, timelines, foreshadowing ledgers, multi-volume outlines, and chapter drafting in one workspace.

## What You Can Do Right Away

- **Start writing immediately in guest preview**: On Hosted Web, the full writing workbench opens without signing in. You can create a new book or load the sample novel, edit chapters in the CodeMirror 6 editor, manage outlines, character cards, worldbuilding sheets, and cross-volume foreshadowing, and export manuscripts locally as TXT, Markdown, DOCX, or EPUB.
- **Connect Nimi PC when you want AI or managed library storage**: Clicking any AI writing, review, planning, or roleplay action — or choosing to sync/save your books to Nimi PC — opens Nimi Center with context so you can connect your PC and assign models.

## AI Model Slots

Youth Fantasy Engine uses Nimi Runtime AI slots rather than storing third-party API keys inside the App:

- **Story Writing (`writing`, required for AI drafting)**: Chapter continuation, inline completion, creative writing, and tavern roleplay.
- **Manuscript Review (`review`, required for AI diagnostics)**: Consistency checks, proofreading, pacing analysis, and foreshadowing review.
- **Outline & Utility (`planning`, optional)**: Setting organization, table extraction, book breakdown, and quick planning.
- **Semantic Recall (`embedding`, optional)**: Vector embeddings for lore and manuscript recall. If left unconfigured, retrieval falls back cleanly to keyword search.

Configure or switch any slot at any time from the Nimi Center drawer or the inline model pills in **Model Settings**.

## Data Handling and Storage

- **Browser Local Drafts (Before Connecting Nimi)**: Books created before connecting Nimi PC are stored only in your browser's local IndexedDB storage. Clearing browser site data or switching browsers removes local drafts unless you export a backup JSON file.
- **Nimi PC Managed Library (When Connected)**: Once connected to your Nimi PC, projects, large chapters, snapshots, revision receipts, and reference libraries are stored in your account-isolated Nimi Runtime managed storage and assets (`nimi-mediated-default`) with atomic conditional manifest updates.
- **Explicit Draft Import Only**: If you wrote drafts locally before connecting to Nimi PC, the App displays a one-time confirmation banner asking whether to import those local drafts into your current Nimi library or discard them. Local guest drafts are never merged silently into an authenticated library.
- **Sign-Out and Account Switch Isolation**: Signing out, switching accounts, or revoking access aborts active AI tasks, clears in-memory private state and caches, and returns cleanly to the library screen.
- **Disconnect Safety**: If your connection to Nimi PC drops mid-write, the App marks uncommitted drafts explicitly instead of claiming they were saved, and verifies only durably committed state upon reconnect.

## Current Limitations

- Static Nimi Web and Managed Web carriers run as single-user personal workbenches without upstream community square, cloud account server, local OS directory sync, or local MCP/ACP daemon bridges.
- AI generation and Nimi PC library synchronization require an active connection to your Nimi PC Runtime with the relevant AI slot configured.

## Help and Support

- Use the built-in **User Guide** inside the workbench for task walkthroughs and writing tips.
- Upstream project homepage: https://github.com/tgxy2026/youth-fantasy-engine
- Issue tracker and feedback: https://github.com/tgxy2026/youth-fantasy-engine/issues
