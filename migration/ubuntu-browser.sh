#!/usr/bin/env bash
# Actions 的 Ubuntu 24.04 只需官方系统包。第三方仓库不可用时不影响浏览器与中文字体安装。
set -euo pipefail
test "${GITHUB_ACTIONS:-}" = true
test -r /etc/apt/sources.list.d/ubuntu.sources
options=(-o Dir::Etc::sourcelist=/etc/apt/sources.list.d/ubuntu.sources -o Dir::Etc::sourceparts=- -o Acquire::Retries=3)
sudo apt-get "${options[@]}" update -qq
sudo apt-get "${options[@]}" install -y --no-install-recommends \
  fonts-noto-cjk fonts-liberation fonts-noto-color-emoji xvfb xauth \
  libgtk-3-0t64 libnss3 libasound2t64 libxss1 libxtst6 libgbm1 libxkbcommon0 \
  libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libxshmfence1 libatk-bridge2.0-0t64 \
  libpangocairo-1.0-0 libpango-1.0-0 libcups2t64 libdrm2 libdbus-1-3 libnspr4
