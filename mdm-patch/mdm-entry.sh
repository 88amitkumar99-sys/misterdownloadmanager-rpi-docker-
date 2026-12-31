#!/bin/sh
# Starts Mister Download Manager: the program in the update folder when it is newer than the one in
# the image (the page's Help, Update now, puts it there), else the one in the image.
built=$(cat /usr/local/share/mdm-build 2>/dev/null || echo 0)
dir="${MDM_DATA_DIR:-/config}/update"
if [ -x "$dir/misterdownloadmanager" ] && [ -f "$dir/build" ]; then
  new=$(cat "$dir/build" 2>/dev/null || echo 0)
  if [ -e "$dir/trying" ]; then
    # The program downloaded last time did not run for 20 seconds: it is left behind.
    rm -rf "$dir.bad"
    mv "$dir" "$dir.bad" 2>/dev/null || rm -rf "$dir"
  elif [ "$new" -gt "$built" ] 2>/dev/null; then
    : > "$dir/trying"
    exec env MDM_BUILD="$new" MDM_UPDATE_TRY="$dir/trying" "$dir/misterdownloadmanager" "$@"
  fi
fi
exec env MDM_BUILD="$built" /usr/local/bin/misterdownloadmanager "$@"
