#!/usr/bin/env bash
set -euo pipefail

case "$RUNNER_OS/$RUNNER_ARCH" in
  Linux/X64)
    platform=linux64
    digest=41e9c565594c390622cf968d82fa4135d9e9a11d06c1515644288cbc844e3380
    ;;
  Linux/ARM64)
    platform=linuxarm64
    digest=a08c0ee6e1c4e02139344b303002dcc7c37cf125d639f1fbd15dabee40fcb525
    ;;
  *)
    echo "::error::Verified FFmpeg requires Linux x64 or arm64"
    exit 1
    ;;
esac

release=https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-10-31-12-59
archive="ffmpeg-n8.1.3-27-g8dca1586f4-${platform}-gpl-8.1.tar.xz"
work=$(mktemp -d "$RUNNER_TEMP/ffmpeg.XXXXXXXX")
cd "$work"
curl --output tools.tar.xz -fsSL --proto '=https' --retry 2 --connect-timeout 10 \
  --retry-max-time 120 --max-time 90 "$release/$archive"
echo "$digest  tools.tar.xz" | sha256sum -c -
tar -xJf tools.tar.xz --strip-components=1
./bin/ffmpeg -version
./bin/ffprobe -version
./bin/ffmpeg -nostdin -v error -f lavfi -i color=size=64x64:rate=10 \
  -f lavfi -i anullsrc=r=44100:cl=stereo -t 0.3 -c:v libx264 -pix_fmt yuv420p -c:a aac smoke.mp4
./bin/ffprobe -v error -show_entries stream=codec_name -of csv=p=0 smoke.mp4 > codecs
grep -Fxq h264 codecs
grep -Fxq aac codecs
echo "$work/bin" >> "$GITHUB_PATH"
