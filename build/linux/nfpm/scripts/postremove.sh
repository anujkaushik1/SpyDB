#!/bin/sh
# SpyDB's .desktop file and its file kinds (spydb.xml) are gone: tell the
# desktop, so Files stops offering SpyDB for them.
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database -q /usr/share/applications || true
fi
if command -v update-mime-database >/dev/null 2>&1; then
  update-mime-database /usr/share/mime || true
fi
exit 0
