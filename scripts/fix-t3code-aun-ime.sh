#!/bin/sh
set -eu

profile_config=${1:?用法：sh scripts/fix-t3code-aun-ime.sh T3配置目录 [系统配置目录]}
system_config=${2:-"$HOME/.config"}
source_bus=$(realpath -e -- "$system_config/ibus/bus")
target_bus="$profile_config/ibus/bus"
if [ ! -d "$source_bus" ]; then
  echo '未找到系统 IBus 连接目录，未修改配置。' >&2
  exit 1
fi
if [ "$(readlink -f -- "$target_bus")" = "$source_bus" ]; then
  echo 'T3 Code-AUN 已使用系统 IBus 连接目录。'
  exit 0
fi

mkdir -p -- "$profile_config/ibus"
backup=''
if [ -e "$target_bus" ] || [ -L "$target_bus" ]; then
  backup=$(mktemp -d "${target_bus}.before-XXXXXXXX")
  mv -- "$target_bus" "$backup/bus"
fi
# 只共享连接发现目录，避免隔离的 XDG_CONFIG_HOME 隐藏桌面输入法；不复制会过期的套接字地址。
if ! ln -s -- "$source_bus" "$target_bus"; then
  if [ -n "$backup" ]; then mv -- "$backup/bus" "$target_bus"; fi
  exit 1
fi
echo "已修复 T3 Code-AUN 输入法连接：$target_bus"
if [ -n "$backup" ]; then echo "原配置备份：$backup/bus"; fi
