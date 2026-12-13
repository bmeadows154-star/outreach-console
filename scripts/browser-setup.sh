#!/usr/bin/env bash
# Provision a Chromium for scripts/check-tab.ts under .browser/ (gitignored).
#
#   scripts/browser-setup.sh
#
# Playwright downloads the browser build itself. Its shared libraries and a
# font are fetched as .deb files with `apt-get download` into a private
# directory tree and unpacked with dpkg-deb -x, so nothing here needs root or
# touches the system package database — a container without sudo can still run
# the check.
#
# The font matters: with no font at all, Chromium's renderer inserts the first
# typed character and silently drops the rest, so per-character typing looks
# broken and screenshots show empty boxes. $BASE/fonts.conf points fontconfig at
# the unpacked font; scripts/check-tab.ts loads it.
#
# The library step repeats: each round reads what `ldd` still cannot find, maps
# those sonames to the packages that ship them, and fetches them. That way the
# dependencies of the dependencies arrive without anyone maintaining a closure.
#
# Re-running is cheap and safe: an unpacked browser, library and font are reused,
# and the script exits at once when all three are in place.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
BASE=$ROOT/.browser
BROWSERS=$BASE/browsers
LIBS=$BASE/libs
APT=$BASE/apt

say() { printf '%s\n' "$*"; }

chrome_bin() { find "$BROWSERS" -maxdepth 3 -type f -name chrome 2>/dev/null | head -1; }
missing_libs() {
  LD_LIBRARY_PATH="$LIBS/usr/lib/x86_64-linux-gnu:$LIBS/usr/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" \
    ldd "$1" 2>/dev/null | awk '/not found$/ { print $1 }' | sort -u
}

# soname -> candidate package names (space separated, first match wins at fetch
# time). Covers a headless Chromium and the libraries those libraries pull in;
# the pairs matter because 24.04 renamed some libraries to *t64 and others kept
# their old name.
package_for() {
  case "$1" in
    libX11.so.6) echo libx11-6 ;;
    libX11-xcb.so.1) echo libx11-xcb1 ;;
    libXau.so.6) echo libxau6 ;;
    libXcomposite.so.1) echo libxcomposite1 ;;
    libXcursor.so.1) echo libxcursor1 ;;
    libXdamage.so.1) echo libxdamage1 ;;
    libXdmcp.so.6) echo libxdmcp6 ;;
    libXext.so.6) echo libxext6 ;;
    libXfixes.so.3) echo libxfixes3 ;;
    libXinerama.so.1) echo libxinerama1 ;;
    libXi.so.6) echo libxi6 ;;
    libXrandr.so.2) echo libxrandr2 ;;
    libXrender.so.1) echo libxrender1 ;;
    libXtst.so.6) echo libxtst6 ;;
    libXxf86vm.so.1) echo libxxf86vm1 ;;
    libasound.so.2) echo "libasound2t64 libasound2" ;;
    libatk-1.0.so.0) echo "libatk1.0-0t64 libatk1.0-0" ;;
    libatk-bridge-2.0.so.0) echo "libatk-bridge2.0-0t64 libatk-bridge2.0-0" ;;
    libatspi.so.0) echo "libatspi2.0-0t64 libatspi2.0-0" ;;
    libavahi-client.so.3) echo libavahi-client3 ;;
    libavahi-common.so.3) echo libavahi-common3 ;;
    libbz2.so.1.0) echo libbz2-1.0 ;;
    libbrotlicommon.so.1 | libbrotlidec.so.1) echo libbrotli1 ;;
    libcairo.so.2) echo libcairo2 ;;
    libcups.so.2) echo "libcups2t64 libcups2" ;;
    libdatrie.so.1) echo libdatrie1 ;;
    libdbus-1.so.3) echo libdbus-1-3 ;;
    libdrm.so.2) echo libdrm2 ;;
    libexpat.so.1) echo libexpat1 ;;
    libfontconfig.so.1) echo libfontconfig1 ;;
    libfreetype.so.6) echo libfreetype6 ;;
    libfribidi.so.0) echo libfribidi0 ;;
    libgbm.so.1) echo libgbm1 ;;
    libgcrypt.so.20) echo libgcrypt20 ;;
    libgio-2.0.so.0 | libglib-2.0.so.0 | libgobject-2.0.so.0) echo "libglib2.0-0t64 libglib2.0-0" ;;
    libGL.so.1) echo libgl1 ;;
    libglapi.so.0) echo libglapi-mesa ;;
    libGLdispatch.so.0) echo libglvnd0 ;;
    libGLX.so.0) echo libglx0 ;;
    libGLX_mesa.so.0) echo libglx-mesa0 ;;
    libgpg-error.so.0) echo libgpg-error0 ;;
    libgraphite2.so.3) echo libgraphite2-3 ;;
    libharfbuzz.so.0) echo libharfbuzz0b ;;
    liblz4.so.1) echo liblz4-1 ;;
    liblzma.so.5) echo liblzma5 ;;
    libnspr4.so) echo libnspr4 ;;
    libnss3.so | libnssutil3.so | libsmime3.so) echo libnss3 ;;
    libpango-1.0.so.0 | libpangocairo-1.0.so.0) echo "libpango-1.0-0t64 libpango-1.0-0" ;;
    libpcre2-8.so.0) echo libpcre2-8-0 ;;
    libpixman-1.so.0) echo libpixman-1-0 ;;
    libpng16.so.16) echo "libpng16-16t64 libpng16-16" ;;
    libselinux.so.1) echo libselinux1 ;;
    libsystemd.so.0) echo libsystemd0 ;;
    libthai.so.0) echo "libthai0t64 libthai0" ;;
    libuuid.so.1) echo libuuid1 ;;
    libwayland-client.so.0) echo libwayland-client0 ;;
    libwayland-cursor.so.0) echo libwayland-cursor0 ;;
    libwayland-egl.so.1) echo libwayland-egl1 ;;
    libxcb.so.1) echo libxcb1 ;;
    libxcb-dri3.so.0) echo libxcb-dri3-0 ;;
    libxcb-glx.so.0) echo libxcb-glx0 ;;
    libxcb-randr.so.0) echo libxcb-randr0 ;;
    libxcb-render.so.0) echo libxcb-render0 ;;
    libxcb-shape.so.0) echo libxcb-shape0 ;;
    libxcb-shm.so.0) echo libxcb-shm0 ;;
    libxcb-sync.so.1) echo libxcb-sync1 ;;
    libxcb-xfixes.so.0) echo libxcb-xfixes0 ;;
    libxkbcommon.so.0) echo libxkbcommon0 ;;
    libxshmfence.so.1) echo libxshmfence1 ;;
    libzstd.so.1) echo libzstd1 ;;
    *) echo "" ;;
  esac
}

mkdir -p "$BROWSERS" "$LIBS" "$APT/lists/partial" "$APT/archives/partial" "$APT/dl" || exit 1

if [ -z "$(chrome_bin)" ]; then
  say "downloading chromium (the only large download)…"
  PLAYWRIGHT_BROWSERS_PATH=$BROWSERS npx --yes playwright install chromium || {
    say "chromium download failed — check the network, then run npm run browser:setup again"
    exit 1
  }
fi
CHROME=$(chrome_bin)
[ -n "$CHROME" ] || { say "no chrome binary under $BROWSERS — run npm run browser:setup again"; exit 1; }
say "chrome: $CHROME"

FONTS=$LIBS/usr/share/fonts
FONTS_CONF=$BASE/fonts.conf
have_libs() { [ -z "$(missing_libs "$CHROME")" ]; }
have_fonts() { [ -f "$FONTS_CONF" ] && [ -n "$(find "$FONTS" -name '*.ttf' -print -quit 2>/dev/null)" ]; }

if have_libs && have_fonts; then
  say "shared libraries and font: already in $LIBS — nothing to do"
  exit 0
fi

# apt without root: every mutable path points inside .browser/apt.
APT_OPTS=(
  -o "Dir::State::Lists=$APT/lists"
  -o "Dir::Cache=$APT"
  -o "Dir::Etc::sourcelist=$APT/sources.list"
  -o "Dir::Etc::sourceparts=-"
  -o "APT::Get::List-Cleanup=0"
  -o "Dir::State::status=/dev/null"
  -o "Acquire::Retries=2"
)
CODENAME=$(. /etc/os-release 2>/dev/null && echo "${UBUNTU_CODENAME:-${VERSION_CODENAME:-noble}}")
if [ ! -s "$APT/sources.list" ]; then
  printf 'deb http://archive.ubuntu.com/ubuntu %s main universe\ndeb http://archive.ubuntu.com/ubuntu %s-updates main universe\ndeb http://security.ubuntu.com/ubuntu %s-security main universe\n' \
    "$CODENAME" "$CODENAME" "$CODENAME" >"$APT/sources.list"
fi
say "reading $CODENAME package lists…"
apt-get "${APT_OPTS[@]}" update >/dev/null 2>&1 || say "apt update had a problem; using whatever is cached"

previous=""
for round in 1 2 3 4; do
  missing=$(missing_libs "$CHROME")
  [ -z "$missing" ] && break
  # Nothing changed last round: another pass would fetch the same names again.
  [ "$missing" = "$previous" ] && break
  previous=$missing
  want=""
  unknown=""
  for soname in $missing; do
    package=$(package_for "$soname")
    if [ -n "$package" ]; then
      want="$want $package"
    else
      unknown="$unknown $soname"
    fi
  done
  say "round $round: missing$(printf ' %s' $missing)"
  if [ -z "${want// /}" ]; then
    say "no known package ships:$unknown — install those packages with apt as root, then run npm run browser:setup again"
    break
  fi
  for package in $(printf '%s\n' $want | sort -u); do
    ( cd "$APT/dl" && apt-get "${APT_OPTS[@]}" -o "Dir::Cache::archives=$APT/dl" download "$package" >/dev/null 2>&1 ) ||
      say "  could not fetch $package — check the network"
  done
  for deb in "$APT/dl"/*.deb; do
    [ -e "$deb" ] || continue
    dpkg-deb -x "$deb" "$LIBS" 2>/dev/null
  done
done

left=$(missing_libs "$CHROME")
if [ -n "$left" ]; then
  say "still missing:$(printf ' %s' $left) — install those packages with apt as root, then run npm run browser:setup again"
  exit 1
fi
say "shared libraries: ready in $LIBS"

# Chromium needs one real font before it will accept keystrokes past the first,
# and fontconfig needs a config file that points at it (this container ships
# neither /usr/share/fonts nor fc-cache).
if ! have_fonts; then
  say "fetching a font (without one Chromium drops every keystroke but the first)…"
  ( cd "$APT/dl" && apt-get "${APT_OPTS[@]}" -o "Dir::Cache::archives=$APT/dl" download fonts-dejavu-core >/dev/null 2>&1 ) ||
    { say "could not fetch fonts-dejavu-core — check the network, then run npm run browser:setup again"; exit 1; }
  for deb in "$APT/dl/fonts-dejavu-core_"*.deb; do
    dpkg-deb -x "$deb" "$LIBS" 2>/dev/null
  done
  mkdir -p "$BASE/font-cache" || exit 1
  cat >"$FONTS_CONF" <<EOF
<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
  <dir>$FONTS</dir>
  <cachedir>$BASE/font-cache</cachedir>
</fontconfig>
EOF
  have_fonts || { say "no font file arrived in $FONTS — check the network, then run npm run browser:setup again"; exit 1; }
fi
say "font: ready in $FONTS"
