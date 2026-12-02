# RynthV

Enable **Agent Bridge** in RynthV and keep the editor open. The bridge uses the live project and RynthV's Undo history.

Build the MCP server with `npm ci` and `npm run build`. Register a stdio MCP server named `rynthv-agent-bridge` with the command `node` and these arguments:

```text
<absolute path to the build>/dist/src/cli.js
--native
rynthv
```

The server and editor run under the same local user. The bridge directory is `agent-bridge` inside the RynthV settings directory. Set `RYNTHV_AGENT_BRIDGE_DIR` when an explicit directory is needed.

Call `sv_status` to confirm that the editor is responding. Use `sv_describe` to discover available actions and read their schemas. For an edit, read the target with `sv_query` and `contextMode: "writeIntent"`, then pass its `contextId` to `sv_command`. Read the target again after each edit or after an expired command. Indices start at 1.

The initial RynthV actions cover project, track, group, note, mixer and instrument inspection, plus guarded track renaming and note, mixer and instrument seed edits. Read a specific track with `get_instrument` before calling `set_instrument_seed` on that track.

Use `get_rendered_instrument_pitch` to read a page of published pitch values in Hz for one instrument group and ensemble member. Frames are 5 ms apart. The result distinguishes an available render from one that is awaiting synthesis.

Use `sv_describe` to check for these editor capabilities:

- `get_audio_tempo` reads saved tempo and beat analysis for an audio track. Beat times are in source-file seconds.
- `get_instrument_articulations` lists the articulations declared by the instrument model.
- `get_group` with `contextMode: "writeIntent"` grants a context for `unlink_group` on that shared group reference. Unlinking gives the reference independent contents.
