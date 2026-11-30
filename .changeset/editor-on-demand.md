---
'@otwdesign/db-ui': patch
'@otwdesign/plugin-db': patch
---

The SQL editor's code loads when the first editor opens.

The app's script was one file of 722 KB (229 KB compressed), and the editor (CodeMirror) was 405 KB
of it. It's now two files. Opening the app downloads 320 KB (99 KB compressed); the editor's file
(131 KB compressed) comes with the first SQL editor, once, and browsers keep it a year like the
rest. If it can't be fetched, the tab says so and offers to try again, and what was typed is kept.
The build stops if the first script grows past 360 KB.

Nothing changes for a host: the files are served from the same addresses, and
`@otwdesign/db-ui/entry` still names the one script and the one stylesheet a page loads.

The CMS plugin adds what it did to a site, which is its menu entry on admin screens and nothing
anywhere else. A test now keeps its two entries from importing more than the SDK, the route table
and the app's two file names, and its browser tests check that the admin's other screens ask
nothing of it.
